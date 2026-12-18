import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { parseModels } from "../src/main";
import { coldStart, split } from "../src/render";
import type { Message, ToolSchema } from "../src/types";

/** The provider process, wired to test/fake-agy.ts. */
class Provider {
  private readonly proc;
  private next = 1;
  private readonly replies = new Map<number, (m: any) => void>();
  private readonly streams = new Map<string, { events: any[]; done: (end: any) => void }>();
  private readonly dir = mkdtempSync(join(tmpdir(), "hya-agy-test-"));

  constructor() {
    const config = join(this.dir, "agy.toml");
    writeFileSync(config, `agy = ${JSON.stringify(join(import.meta.dir, "fake-agy.ts"))}\n`);
    const proc = Bun.spawn(["bun", "run", join(import.meta.dir, "..", "src", "main.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, HYA_BUNDLE_CONFIG_FILE: config },
    });
    this.proc = proc;
    void (async () => {
      for await (const line of createInterface({ input: Readable.fromWeb(proc.stdout as any) })) {
        const m = JSON.parse(line);
        if (m.method === "provider/stream_event") this.streams.get(m.params.stream_id)!.events.push(...m.params.events);
        else if (m.method === "provider/stream_end") this.streams.get(m.params.stream_id)!.done(m.params);
        else this.replies.get(m.id)?.(m);
      }
    })();
  }

  request(method: string, params: unknown): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.replies.set(id, resolve);
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      this.proc.stdin.flush();
    });
  }

  async stream(params: Record<string, unknown>, afterAck?: (id: string) => Promise<unknown>): Promise<{ events: any[]; error: any }> {
    const stream_id = crypto.randomUUID();
    const events: any[] = [];
    const end = new Promise<any>((done) => this.streams.set(stream_id, { events, done }));
    const ack = await this.request("provider/stream_start", { stream_id, kind: "agy", ...params });
    expect(ack.result).toEqual({ ok: true });
    await afterAck?.(stream_id);
    const { error } = await end;
    return { events, error };
  }

  async stop() {
    await this.request("shutdown", {});
    await this.proc.exited;
    rmSync(this.dir, { recursive: true });
  }
}

const tools: ToolSchema[] = [
  { name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
];
const user = (id: string, text: string): Message => ({ role: "user", id, parts: [{ type: "text", id: `${id}p`, text }] });
const text = (events: any[], type = "text_delta") => events.filter((e) => e.type === type).map((e) => e.delta).join("");
const finished = (events: any[]) => events.find((e) => e.type === "message_finished");

let provider: Provider;
beforeAll(async () => {
  provider = new Provider();
  const init = await provider.request("initialize", { protocol_version: 1 });
  expect(init.result.providers[0].kind).toBe("agy");
});
afterAll(() => provider.stop());

test("a text round streams reasoning, text and usage, and denies agy's own tools", async () => {
  const { events, error } = await provider.stream({
    session: "a", message: "a2", model: "agy/gemini-4-neon", reasoning_effort: "max",
    system: "be brief", messages: [user("a1", "hello")], tools: [],
  });
  expect(error).toBeNull();
  expect(text(events, "reasoning_delta")).toBe("thinking");
  expect(text(events)).toMatch(
    /^session 1 model gemini-4-neon level xhigh read_file deny: system=In this conversation no tools are available.*\n\nbe brief hello$/s,
  );
  expect(finished(events)).toMatchObject({
    finish: "stop", session: "a", message: "a2",
    tokens: { input: 10, output: 5, reasoning: 2, cache_read: 3, cache_write: 0 },
  });
  expect(events.map((e) => e.type)).toEqual([
    "reasoning_start", "reasoning_delta", "reasoning_end",
    "text_start", "text_delta", "text_delta", "text_end", "message_finished",
  ]);
});

test("tool calls go to hya and their results back to the same agy turn", async () => {
  const base = { session: "b", model: "gemini-4-neon", tools };
  const messages: Message[] = [user("b1", 'call read {"path":"x.txt"}')];
  const r1 = await provider.stream({ ...base, message: "b2", messages });
  expect(r1.error).toBeNull();
  const req = r1.events.find((e) => e.type === "tool_call_requested");
  expect(req).toMatchObject({ name: "read", input: { path: "x.txt" } });
  expect(finished(r1.events).finish).toBe("tool_calls");

  const assistant: Message = {
    role: "assistant", id: "b2",
    parts: [{ type: "tool", id: req.part, call_id: req.call, name: "read",
      state: { phase: "completed", input: { path: "x.txt" }, output: { output: "contents" }, time_ms: 1 } }],
  };
  const r2 = await provider.stream({ ...base, message: "b3", messages: [...messages, assistant] });
  expect(r2.error).toBeNull();
  expect(text(r2.events)).toBe("tool said contents");
  expect(finished(r2.events)).toMatchObject({ finish: "stop", message: "b3" });

  // A follow-up continues the session; an edited history starts a new one.
  const done: Message = { role: "assistant", id: "b3", parts: [{ type: "text", id: "b3p", text: "tool said contents" }] };
  const r3 = await provider.stream({ ...base, message: "b5", messages: [...messages, assistant, done, user("b4", "again")] });
  expect(text(r3.events)).toMatch(/^session (\d+) .* again$/);
  const session = /^session (\d+)/.exec(text(r3.events))![1];
  const r4 = await provider.stream({ ...base, message: "b7", messages: [user("b1", "edited"), done, user("b6", "next")] });
  expect(text(r4.events)).toContain("<conversation_history>");
  expect(text(r4.events)).not.toStartWith(`session ${session} `);
});

test("a tool call agy gave up on makes the next round start over from the transcript", async () => {
  const base = { session: "t", model: "gemini-4-neon", tools };
  const messages: Message[] = [user("t1", 'call read {"path":"slow"} timeout')];
  const r1 = await provider.stream({ ...base, message: "t2", messages });
  const req = r1.events.find((e) => e.type === "tool_call_requested");
  expect(finished(r1.events).finish).toBe("tool_calls");
  await Bun.sleep(400); // agy's deadline passes while hya runs the tool

  const assistant: Message = {
    role: "assistant", id: "t2",
    parts: [{ type: "tool", id: req.part, call_id: req.call, name: "read",
      state: { phase: "completed", input: { path: "slow" }, output: "late result", time_ms: 1 } }],
  };
  const r2 = await provider.stream({ ...base, message: "t3", messages: [...messages, assistant] });
  expect(r2.error).toBeNull();
  const out = text(r2.events);
  expect(out).not.toContain("the tool timed out");
  expect(out).toContain("<tool_result>\nlate result\n</tool_result>");
  expect(out).toEndWith("Continue from the conversation history and the latest tool results above.");
});

test("cancelling a round ends its stream", async () => {
  const { error } = await provider.stream(
    { session: "c", message: "c2", model: "gemini-4-neon", tools, messages: [user("c1", "wait")] },
    (stream_id) => provider.request("provider/stream_cancel", { stream_id }),
  );
  expect(error).toEqual({ kind: "stream_interrupted", message: "stream cancelled" });
});

test("a model request agy reports as text fails the round with its HTTP status", async () => {
  const { events, error } = await provider.stream({
    session: "e", message: "e2", model: "gemini-4-neon", messages: [user("e1", "upstream")], tools: [],
  });
  expect(error).toMatchObject({ kind: "http_status", status: 400 });
  expect(error.message).toStartWith("agy: INVALID_ARGUMENT (code 400): * GenerateContentRequest.contents");
  expect(events.filter((e) => e.type.startsWith("text_"))).toEqual([]);
  expect(finished(events)).toBeUndefined();
});

test("a reply that starts with a warning sign is still text", async () => {
  const { events, error } = await provider.stream({
    session: "w", message: "w2", model: "gemini-4-neon", messages: [user("w1", "warn")], tools: [],
  });
  expect(error).toBeNull();
  expect(text(events)).toStartWith("\u26a0 careful");
  expect(finished(events)).toMatchObject({ finish: "stop" });
});

test("tool arrays reach agy with items, so Gemini accepts them", async () => {
  const bare: ToolSchema = {
    name: "ask",
    description: "Ask",
    input_schema: {
      type: "object",
      properties: {
        questions: { type: "array" },
        nested: { anyOf: [{ type: ["array", "null"] }, { type: "string" }] },
        tags: { type: "array", items: { type: "string" } },
      },
    },
  };
  const { events, error } = await provider.stream({
    session: "i", message: "i2", model: "gemini-4-neon", messages: [user("i1", "hello")], tools: [bare],
  });
  expect(error).toBeNull();
  expect(text(events)).toEndWith("hello");
});

test("models group effort variants", () => {
  const models = parseModels(
    "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\n" +
      "gemini-pro-orchestrator\tOrchestrator (Carbon)\n",
  );
  expect(models).toEqual([
    { id: "gemini-4-neon", display_name: "Gemini 4 Neon", reasoning_variants: ["low", "high"], reasoning_default: "high", tools: true, image_input: true },
    { id: "gemini-pro-orchestrator", display_name: "Orchestrator (Carbon)", reasoning_variants: [], reasoning_default: undefined, tools: true, image_input: true },
  ]);
});

test("long input is split into prompts at character boundaries", () => {
  const big = "é".repeat(100_000); // 200 KB
  expect(split(big, 1000).every((c) => Buffer.byteLength(c) <= 1000)).toBe(true);
  expect(split(big, 1000).join("")).toBe(big);
  const prompts = coldStart([user("1", big), user("2", "last")], false);
  expect(prompts.length).toBe(2);
  expect(prompts[1].at(-1)).toEqual({ type: "text", text: "last" });
});

test("AGY generic MCP calls reach the session relay", async () => {
  const r = await provider.stream({ session: "generic", message: "g2", model: "gemini-4-carbon",
    tools, messages: [user("g1", 'generic call read {"path":"x"}')] });
  expect(r.error).toBeNull();
  expect(r.events.find((e) => e.type === "tool_call_requested")).toMatchObject({ name: "read", input: { path: "x" } });
  expect(finished(r.events).finish).toBe("tool_calls");
});

for (const scenario of ["generic conflict call read", "generic foreign call read", "generic call unknown", "call unknown"]) {
  test(`reject ${scenario} and surface empty turns`, async () => {
    const r = await provider.stream({ session: scenario, message: "d2", model: "gemini-4-carbon",
      tools, messages: [user("d1", `${scenario} {} expect-deny`)] });
    expect(r.error.message).toContain("without an answer or tool call");
    expect(finished(r.events)).toBeUndefined();
  });
}
