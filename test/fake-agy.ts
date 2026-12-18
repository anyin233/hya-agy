#!/usr/bin/env bun
/**
 * A scripted `agy acp` for tests. Every prompt asks permission for agy's read_file and
 * reports the outcome. Then a prompt whose last block contains
 * - `wait` runs until cancelled;
 * - `call <tool> <json>` calls that hya tool through the MCP server and reports its result,
 *   or with `timeout` also in the prompt, fails the call after 200 ms as agy's deadline would;
 * - `upstream` fails the model request the way agy does: the error as text, then end_turn
 *   without usage. So does any prompt while a hya tool declares an array without `items`,
 *   which Gemini rejects;
 * - `warn` replies with text that starts with a warning sign;
 * - anything else is echoed.
 */

import { createInterface } from "node:readline";
import { Readable } from "node:stream";

if (process.argv[2] !== "acp") process.exit(2);

type Msg = { jsonrpc: "2.0"; id?: number; method?: string; params?: any; result?: any; error?: any };
const send = (m: Omit<Msg, "jsonrpc">) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);

let nextId = 1000;
const waiting = new Map<number, (m: Msg) => void>();
const ask = (method: string, params: unknown) =>
  new Promise<Msg>((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    send({ id, method, params });
  });

class Mcp {
  private next = 1;
  private readonly waiting = new Map<number, (m: Msg) => void>();
  private readonly proc;
  constructor(command: string, args: string[]) {
    const proc = Bun.spawn([command, ...args], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    this.proc = proc;
    void (async () => {
      for await (const line of createInterface({ input: toNode(proc.stdout) })) {
        const m = JSON.parse(line) as Msg;
        this.waiting.get(m.id!)?.(m);
      }
    })();
  }
  request(method: string, params: unknown): Promise<Msg> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      this.proc.stdin.flush();
    });
  }
  kill() {
    this.proc.kill();
  }
}

function toNode(stream: ReadableStream<Uint8Array>) {
  return Readable.fromWeb(stream as any);
}

interface Session {
  server?: string;
  id: string;
  n: number;
  model?: string;
  level?: string;
  system?: string;
  mcp?: Mcp;
  tools: string[];
  /** A hya tool array without `items`, by JSON path. */
  bare?: string;
  cancelled: boolean;
}
const sessions = new Map<string, Session>();
let created = 0;

const update = (sessionId: string, u: unknown) => send({ method: "session/update", params: { sessionId, update: u } });
const say = (s: Session, text: string) =>
  update(s.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

/** `text` is the whole prompt; commands come from its last block, the latest message. */
async function prompt(s: Session, text: string, last: string): Promise<unknown> {
  update(s.id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  const perm = await ask("session/request_permission", {
    sessionId: s.id,
    toolCall: { toolCallId: "t1", name: "read_file", title: "read_file" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  });
  const readFile = perm.result.outcome.optionId;
  if (last.includes("upstream") || s.bare) {
    say(s, `\n\u26a0 INVALID_ARGUMENT (code 400): * ${s.bare ?? "GenerateContentRequest.contents"}: missing field.\n`);
    return { stopReason: "end_turn" };
  }
  if (last.includes("warn")) say(s, "\u26a0 careful");
  if (last.includes("wait")) {
    while (!s.cancelled) await Bun.sleep(10);
    return { stopReason: "cancelled" };
  }
  const call = /call (\S+) (\{.*\})/.exec(last);
  if (call && s.mcp) {
    const name = last.includes("generic") ? "call_mcp_tool" : `mcp_${s.server}_${call[1]}`;
    const args = { ServerName: last.includes("foreign") ? "hya_other" : s.server, ToolName: call[1], Arguments: JSON.parse(call[2]) };
    const rawInput = last.includes("conflict") ? { ...args, ServerName: "other" } : args;
    const p = await ask("session/request_permission", {
      sessionId: s.id,
      toolCall: { toolCallId: "t2", name, title: name, args, rawInput },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });
    if (last.includes("expect-deny")) {
      if (p.result.outcome.optionId !== "deny") throw new Error("unexpected approval");
      if (!last.includes("conflict")) say(s, "  ");
      return { stopReason: "end_turn", usage: {} };
    }
    if (p.result.outcome.optionId !== "allow") throw new Error("hya tool denied");
    const pending = s.mcp.request("tools/call", { name: call[1], arguments: JSON.parse(call[2]) });
    if (last.includes("timeout")) {
      // agy's MCP deadline: fail the call and go on without its result.
      await Bun.sleep(200);
      update(s.id, { sessionUpdate: "tool_call_update", toolCallId: "t2", name, status: "failed" });
      say(s, "the tool timed out");
      return { stopReason: "end_turn", usage: {} };
    }
    const r = await pending;
    if (s.cancelled) return { stopReason: "cancelled" };
    say(s, `tool said ${r.result.content[0].text}${r.result.isError ? " (error)" : ""}`);
  } else {
    say(s, `session ${s.n} model ${s.model} level ${s.level ?? "-"} read_file ${readFile}: `);
    say(s, text);
  }
  return {
    stopReason: "end_turn",
    usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 3, cachedWriteTokens: 0, totalTokens: 18 },
  };
}

function bareArray(schema: any, at: string): string | undefined {
  if (Array.isArray(schema)) {
    for (const [i, v] of schema.entries()) {
      const found = bareArray(v, `${at}[${i}]`);
      if (found) return found;
    }
  } else if (schema && typeof schema === "object") {
    if (schema.type === "array" && !("items" in schema)) return `${at}.items`;
    for (const [k, v] of Object.entries(schema)) {
      const found = bareArray(v, `${at}.${k}`);
      if (found) return found;
    }
  }
  return undefined;
}

async function handle(m: Msg): Promise<unknown> {
  const p = m.params;
  switch (m.method) {
    case "initialize":
      return { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } };
    case "session/new": {
      const s: Session = { id: `s${++created}`, n: created, system: p._meta?.antigravity?.systemPrompt?.append, tools: [], cancelled: false };
      for (const srv of p.mcpServers) {
        s.server = srv.name;
        s.mcp = new Mcp(srv.command, srv.args);
        await s.mcp.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "fake" } });
        const list = await s.mcp.request("tools/list", {});
        s.tools = list.result.tools.map((t: { name: string }) => t.name);
        for (const t of list.result.tools) s.bare ??= bareArray(t.inputSchema, `${t.name}.parameters`);
      }
      sessions.set(s.id, s);
      return { sessionId: s.id };
    }
    case "session/set_config_option": {
      const s = sessions.get(p.sessionId)!;
      if (p.configId === "model") s.model = p.value;
      else s.level = p.value;
      return { configOptions: [] };
    }
    case "session/prompt": {
      const s = sessions.get(p.sessionId)!;
      const blocks: string[] = p.prompt.map((b: { type: string; text?: string }) => (b.type === "text" ? b.text : `[${b.type}]`));
      return prompt(s, `${s.system ? `system=${s.system} ` : ""}${blocks.join("|")}`, blocks.at(-1)!);
    }
    case "session/cancel":
      sessions.get(p.sessionId)!.cancelled = true;
      return undefined;
    case "session/close":
      sessions.get(p.sessionId)?.mcp?.kill();
      sessions.delete(p.sessionId);
      return {};
  }
  throw new Error(`unexpected ${m.method}`);
}

for await (const line of createInterface({ input: process.stdin })) {
  const m = JSON.parse(line) as Msg;
  if (m.method === undefined) {
    waiting.get(m.id!)?.(m);
    continue;
  }
  void handle(m).then(
    (result) => m.id !== undefined && send({ id: m.id, result }),
    (err: Error) => m.id !== undefined && send({ id: m.id, error: { code: -32000, message: err.message } }),
  );
}
