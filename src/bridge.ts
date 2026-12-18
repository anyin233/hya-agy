/**
 * hya rounds on agy ACP sessions. One agy session serves one hya session for as long as
 * hya's transcript keeps extending what agy has seen:
 *
 * - A tool call ends the hya round, while agy's MCP call stays open. The next round
 *   answers it with hya's tool result, and agy's turn goes on.
 * - After agy's turn ends, a round whose only new message is a user message becomes the
 *   next prompt.
 * - Anything else (compaction, an edit, other settings) starts a new agy session from the
 *   whole transcript.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Acp } from "./acp";
import { type McpCall, McpHub, wireNames } from "./mcp";
import { type Block, coldStart, followUp, isRecord, toolResultText } from "./render";
import {
  type Event,
  type FinishReason,
  ProviderError,
  type ReasoningEffort,
  type StreamStart,
  type TokenUsage,
  type ToolSchema,
} from "./types";

const MAX_SESSIONS = 16;

/** AGY 1.6 wraps MCP calls. Check both target representations when supplied. */
function allowedTool(e: Entry, tool: Record<string, unknown>): boolean {
  const name = tool.name ?? tool.title;
  const prefix = `mcp_${e.server}_`;
  if (typeof name === "string" && name.startsWith(prefix)) return e.tools.has(name.slice(prefix.length));
  if (name !== "call_mcp_tool") return false;
  const input = tool.args ?? tool.rawInput;
  if (!isRecord(input) || input.ServerName !== e.server ||
      typeof input.ToolName !== "string" || !e.tools.has(input.ToolName)) return false;
  return [tool.args, tool.rawInput].every((x) => x === undefined ||
    (isRecord(x) && x.ServerName === e.server && x.ToolName === input.ToolName));
}

/**
 * agy runs some built-in tools, read_file among them, without asking the client. This
 * workspace hook makes it ask for every tool, and the bridge allows only hya's.
 */
const HOOKS = {
  "hya-gate": {
    PreToolUse: [{
      matcher: "*",
      hooks: [{
        type: "command",
        command: `echo '{"decision":"force_ask","reason":"hya runs the tools"}'`,
        timeout: 5,
      }],
    }],
  },
};

/** agy's own system prompt offers its built-in tools; a denied one ends agy's turn without an answer. */
function toolGuide(tools: number, server: string): string {
  return tools === 0
    ? "In this conversation no tools are available: your built-in tools are disabled. Answer directly."
    : `Use only MCP server ${server} via call_mcp_tool (ServerName: "${server}", ToolName, Arguments) ` +
        `or its directly advertised mcp_${server}_ tools. Built-in tools are disabled.`;
}

type Signal =
  | { kind: "text"; text: string }
  | { kind: "thought"; text: string }
  | { kind: "call"; call: McpCall }
  | { kind: "done"; result: Record<string, unknown> }
  | { kind: "error"; error: Error };

interface Entry {
  session: string;
  key: string;
  token: string;
  server: string;
  approved: Set<string>;
  acpId?: string;
  tools: Map<string, ToolSchema>;
  call(call: McpCall): void;
  state: "running" | "awaiting" | "idle";
  /** Transcript message IDs agy has seen, and the assistant message of the last round. */
  prefix: string[];
  assistantId: string;
  /** Tool calls of the last round, waiting for hya's results. */
  expected: { callId: string; reply: McpCall["reply"] }[];
  signals: Signal[];
  wake?: () => void;
  /** Input-only prompts of a split message: their output is dropped. */
  muted: boolean;
  /** MCP calls agy waits on that hya has not answered. */
  unreplied: number;
  /** Usage of muted prompts, added to the round that ends the turn. */
  usage: TokenUsage;
  closed: boolean;
}

/** An event as hya receives it. */
export type WireEvent = Event & { session: string; message: string };
export type Emit = (events: WireEvent[]) => Promise<void>;

export class Bridge {
  private acp?: Acp;
  private acpReady?: Promise<Acp>;
  /** By hya session, least recently used first. */
  private readonly sessions = new Map<string, Entry>();
  private readonly byAcp = new Map<string, Entry>();
  private readonly byToken = new Map<string, Entry>();

  private readonly hub: McpHub;

  private constructor(
    private readonly agy: string,
    /** Command that runs the MCP relay, before the socket and token arguments. */
    private readonly relay: string[],
    private readonly dir: string,
  ) {
    this.hub = new McpHub(join(dir, "mcp.sock"), (token) => this.byToken.get(token));
  }

  static async create(agy: string, relay: string[]): Promise<Bridge> {
    const dir = mkdtempSync(join(tmpdir(), "hya-agy-")); // mode 0700
    mkdirSync(join(dir, ".agents"));
    writeFileSync(join(dir, ".agents", "hooks.json"), JSON.stringify(HOOKS));
    const bridge = new Bridge(agy, relay, dir);
    await bridge.hub.listen();
    return bridge;
  }

  shutdown(): void {
    for (const e of [...this.sessions.values()]) this.close(e, new ProviderError("stream_interrupted", "shutting down"));
    this.acp?.kill();
    this.hub.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async stream(p: StreamStart, emit: Emit, signal: AbortSignal): Promise<void> {
    const key = JSON.stringify([p.model, p.reasoning_effort ?? null, p.system ?? null, p.tools, Boolean(p.images)]);
    const entry = this.resume(p, key) ?? (await this.open(p, key));
    const cancel = () => this.close(entry, new ProviderError("stream_interrupted", "stream cancelled"));
    if (signal.aborted) cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      await this.round(entry, p, emit);
    } catch (err) {
      this.close(entry, err as Error);
      throw err;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  private resume(p: StreamStart, key: string): Entry | undefined {
    const e = this.sessions.get(p.session);
    if (!e || e.key !== key) return undefined;
    const n = e.prefix.length;
    if (p.messages.length !== n + 1 || e.prefix.some((id, i) => p.messages[i].id !== id)) return undefined;
    const last = p.messages[n];
    if (e.state === "awaiting") {
      if (last.role !== "assistant" || last.id !== e.assistantId) return undefined;
      const parts = new Map(last.parts.flatMap((x) => (x.type === "tool" ? [[x.call_id, x.state] as const] : [])));
      const states = e.expected.map((c) => parts.get(c.callId));
      if (states.some((s) => s?.phase !== "completed" && s?.phase !== "error")) return undefined;
      e.expected.forEach((c, i) => {
        const r = toolResultText(states[i]!);
        c.reply(r.text, r.isError);
      });
      e.expected = [];
    } else if (e.state === "idle") {
      if (last.role !== "user") return undefined;
      this.prompt(e, followUp(last.parts, Boolean(p.images)));
    } else {
      return undefined;
    }
    e.state = "running";
    this.sessions.delete(p.session);
    this.sessions.set(p.session, e);
    return e;
  }

  private async open(p: StreamStart, key: string): Promise<Entry> {
    const old = this.sessions.get(p.session);
    if (old) this.close(old, new ProviderError("stream_interrupted", "superseded"));
    const acp = await this.connect();
    const e: Entry = {
      session: p.session,
      key,
      token: randomUUID(),
      // Avoid agy's implicit renaming when multiple sessions register the same server.
      server: "hya_" + randomUUID().slice(0, 8),
      approved: new Set(),
      tools: wireNames(p.tools),
      call: (call) => {
        if (e.muted) return call.reply("The input is not complete yet. Wait for its last part before calling tools.", true);
        e.unreplied++;
        const reply = call.reply;
        push(e, { kind: "call", call: { ...call, reply: (text, isError) => (e.unreplied--, reply(text, isError)) } });
      },
      state: "running",
      prefix: [],
      assistantId: p.message,
      expected: [],
      signals: [],
      muted: false,
      unreplied: 0,
      usage: zeroUsage(),
      closed: false,
    };
    this.byToken.set(e.token, e); // agy starts the MCP server during session/new
    this.sessions.set(p.session, e);
    this.evict();
    try {
      const mcpServers = p.tools.length === 0
        ? []
        : [{ name: e.server, command: this.relay[0], args: [...this.relay.slice(1), this.hub.path, e.token], env: [] }];
      const append = [toolGuide(p.tools.length, e.server), p.system].filter(Boolean).join("\n\n");
      const meta = { antigravity: { systemPrompt: { append } } };
      const created = await acp.request("session/new", { cwd: this.dir, mcpServers, _meta: meta });
      if (e.closed) {
        this.closeAcp(created.sessionId);
        throw new ProviderError("stream_interrupted", "stream cancelled");
      }
      e.acpId = created.sessionId as string;
      this.byAcp.set(e.acpId, e);
      const model = p.model.slice(p.model.lastIndexOf("/") + 1);
      await acp.request("session/set_config_option", { sessionId: e.acpId, configId: "model", value: model });
      const level = thoughtLevel(p.reasoning_effort);
      if (level) {
        await acp.request("session/set_config_option", { sessionId: e.acpId, configId: "thought_level", value: level });
      }
    } catch (err) {
      this.close(e, err as Error);
      throw err;
    }
    this.prompt(e, coldStart(p.messages, Boolean(p.images)));
    return e;
  }

  /** Send prompts in order; the last one's turn is the round's. */
  private prompt(e: Entry, prompts: Block[][]): void {
    void (async () => {
      const acp = await this.connect();
      for (let i = 0; i < prompts.length; i++) {
        e.muted = i + 1 < prompts.length;
        const result = await acp.request("session/prompt", { sessionId: e.acpId, prompt: prompts[i] });
        if (!e.muted) push(e, { kind: "done", result });
        else if (result.stopReason !== "end_turn") {
          throw new ProviderError("transport", `agy stopped on input part ${i + 1}: ${result.stopReason}`);
        } else addUsage(e.usage, result.usage);
      }
    })().catch((error: Error) => push(e, { kind: "error", error }));
  }

  private async round(e: Entry, p: StreamStart, emit: Emit): Promise<void> {
    const ev = (x: Event): WireEvent => ({ ...x, session: p.session, message: p.message });
    let open: { kind: "text" | "reasoning"; part: string } | undefined;
    const closeOpen = (): Event[] => {
      if (!open) return [];
      const end = { type: `${open.kind}_end`, part: open.part } as Event;
      open = undefined;
      return [end];
    };
    let visible = false;
    // agy reports a failed model request as a turn whose text is the error. Until this round's
    // text shows it is not one, hold it back so an error does not reach the transcript.
    let held: string | undefined = "";
    while (true) {
      const s = await next(e);
      if (s.kind === "error") throw s.error;
      if (s.kind === "text" && held !== undefined) {
        held += s.text;
        if (/^\s*$|^\s*\u26a0/.test(held)) continue;
        s.text = held;
        held = undefined;
      }
      if ((s.kind === "call" || s.kind === "done") && held) {
        const failure = s.kind === "done" ? upstreamError(held, s.result) : undefined;
        if (failure) throw failure;
        const text = held;
        held = undefined;
        e.signals.unshift(s);
        e.signals.unshift({ kind: "text", text });
        continue;
      }
      if (s.kind === "text" || s.kind === "thought") {
        if (s.kind === "text" && s.text.trim()) visible = true;
        const kind = s.kind === "text" ? "text" : "reasoning";
        const out: Event[] = [];
        if (open?.kind !== kind) {
          out.push(...closeOpen());
          open = { kind, part: randomUUID() };
          out.push({ type: `${kind}_start`, part: open.part });
        }
        out.push({ type: `${kind}_delta`, part: open.part, delta: s.text });
        await emit(out.map(ev));
      } else if (s.kind === "call") {
        const out = closeOpen();
        // Calls agy has already made join this round; later ones wait for the next.
        for (let c: Signal | undefined = s; c?.kind === "call"; c = e.signals[0]?.kind === "call" ? e.signals.shift() : undefined) {
          const call = randomUUID(); // hya parses part and call IDs as UUIDs
          const part = randomUUID();
          const name = c.call.tool.name;
          out.push(
            { type: "tool_input_start", part, call, name },
            { type: "tool_input_delta", part, call, name, delta: JSON.stringify(c.call.args) },
            { type: "tool_call_requested", part, call, name, input: c.call.args },
          );
          e.expected.push({ callId: call, reply: c.call.reply });
        }
        out.push({ type: "message_finished", role: "assistant", finish: "tool_calls" });
        e.state = "awaiting";
        e.prefix = p.messages.map((m) => m.id);
        e.assistantId = p.message;
        await emit(out.map(ev));
        return;
      } else {
        if (!visible && finishReason(s.result.stopReason) === "stop") {
          await emit(closeOpen().map(ev));
          throw new ProviderError("transport", "agy ended without an answer or tool call; check MCP permissions");
        }
        e.approved.clear();
        const tokens = e.usage;
        addUsage(tokens, s.result.usage);
        e.usage = zeroUsage();
        e.state = "idle";
        e.prefix = p.messages.map((m) => m.id);
        if (e.prefix.at(-1) !== p.message) e.prefix.push(p.message);
        e.assistantId = p.message;
        const finished: Event = { type: "message_finished", role: "assistant", finish: finishReason(s.result.stopReason), tokens };
        await emit([...closeOpen(), finished].map(ev));
        return;
      }
    }
  }

  private connect(): Promise<Acp> {
    if (this.acpReady) return this.acpReady;
    const acp = new Acp([this.agy, "acp"], this.dir, {
      update: (sessionId, update) => {
        const e = this.byAcp.get(sessionId);
        if (!e || e.muted) return;
        // agy waits 3 minutes for an MCP call, then fails it and lets the model go on. That turn
        // no longer matches hya's transcript, so the next round starts a new agy session.
        if (update.sessionUpdate === "tool_call_update" && update.status === "failed" && e.unreplied > 0 &&
            typeof update.toolCallId === "string" && e.approved.has(update.toolCallId)) {
          return this.close(e, new ProviderError("stream_interrupted", "agy stopped waiting for a hya tool result"));
        }
        const content = update.content;
        if (!isRecord(content) || content.type !== "text" || typeof content.text !== "string") return;
        if (update.sessionUpdate === "agent_message_chunk") push(e, { kind: "text", text: content.text });
        else if (update.sessionUpdate === "agent_thought_chunk") push(e, { kind: "thought", text: content.text });
      },
      permission: (params) => {
        const tool = isRecord(params.toolCall) ? params.toolCall : {};
        const e = this.byAcp.get(params.sessionId as string);
        const allow = e && allowedTool(e, tool);
        if (allow && typeof tool.toolCallId === "string") e.approved.add(tool.toolCallId);
        const options = (params.options ?? []) as { optionId: string; kind: string }[];
        return options.find((o) => o.kind === (allow ? "allow_once" : "reject_once"))?.optionId;
      },
      exit: (error) => {
        if (this.acp === acp) {
          this.acp = undefined;
          this.acpReady = undefined;
        }
        for (const e of [...this.sessions.values()]) this.close(e, error);
      },
    });
    this.acp = acp;
    this.acpReady = acp
      .request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      })
      .then(() => acp);
    return this.acpReady;
  }

  private close(e: Entry, reason: Error): void {
    if (e.closed) return;
    e.closed = true;
    if (this.sessions.get(e.session) === e) this.sessions.delete(e.session);
    this.byToken.delete(e.token);
    this.hub.drop(e.token);
    if (e.acpId) {
      this.byAcp.delete(e.acpId);
      this.closeAcp(e.acpId);
    }
    push(e, { kind: "error", error: reason });
  }

  private closeAcp(sessionId: string): void {
    if (!this.acp?.alive) return;
    this.acp.notify("session/cancel", { sessionId });
    this.acp
      .request("session/close", { sessionId })
      .catch((err: Error) => console.error(`hya-agy: closing an agy session: ${err.message}`));
  }

  private evict(): void {
    for (const e of this.sessions.values()) {
      if (this.sessions.size <= MAX_SESSIONS) return;
      if (e.state !== "running") this.close(e, new ProviderError("stream_interrupted", "evicted"));
    }
  }
}

function push(e: Entry, s: Signal): void {
  e.signals.push(s);
  e.wake?.();
  e.wake = undefined;
}

async function next(e: Entry): Promise<Signal> {
  while (e.signals.length === 0) await new Promise<void>((r) => (e.wake = r));
  return e.signals.shift()!;
}

/** agy's thought levels are low, medium, high (its default) and xhigh. */
export function thoughtLevel(effort: ReasoningEffort | null | undefined): string | undefined {
  switch (effort) {
    case null:
    case undefined:
      return undefined;
    case "off":
    case "minimal":
      return "low";
    case "max":
      return "xhigh";
    default:
      return effort;
  }
}

/**
 * A failed model request that agy ended as a normal turn: text such as
 * `⚠ INVALID_ARGUMENT (code 400): …` and a result without usage. A real reply always carries usage.
 */
export function upstreamError(text: string, result: Record<string, unknown>): ProviderError | undefined {
  if (result.stopReason !== "end_turn" || result.usage !== undefined) return undefined;
  const m = /^\s*\u26a0\s*(([A-Z_]+) \(code (\d{3})\):[\s\S]*?)\s*$/.exec(text);
  if (!m) return undefined;
  return new ProviderError("http_status", `agy: ${m[1]}`, Number(m[3]));
}

function finishReason(stop: unknown): FinishReason {
  if (stop === "max_tokens") return "length";
  if (stop === "cancelled") return "cancelled";
  return "stop";
}

function zeroUsage(): TokenUsage {
  return { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0 };
}

/** ACP usage of one prompt; agy's input excludes cached tokens and output includes thoughts. */
function addUsage(to: TokenUsage, u: unknown): void {
  if (!isRecord(u)) return;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  to.input += n("inputTokens");
  to.output += n("outputTokens");
  to.reasoning += n("thoughtTokens");
  to.cache_read += n("cachedReadTokens");
  to.cache_write += n("cachedWriteTokens");
}
