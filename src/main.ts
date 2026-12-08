/**
 * hya process provider `agy`: NDJSON JSON-RPC 2.0 on stdio, served through `agy acp`.
 * Run as `main.mjs mcp-relay <socket> <token>`, it is instead the MCP server agy starts.
 */

import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { Bridge, type WireEvent } from "./bridge";
import { relay } from "./mcp";
import { isRecord } from "./render";
import { ProviderError, type StreamStart } from "./types";

const VERSION = "0.2.1";
const EFFORTS = ["low", "medium", "high", "xhigh"];

export const PROVIDER = {
  kind: "agy",
  aliases: [],
  description: "Antigravity models (Gemini and others) through the agy CLI",
  min_output_tokens: 1,
  prompt_cache: false,
  tool_images: false,
  reasoning_replay: "none",
  reasoning_variant_labels: EFFORTS,
  supports_subscription_auth: true,
};

/** `~/.config/hya/bundles/anyin233/agy.toml`; hya names it even when it does not exist. */
export function loadConfig(path = process.env.HYA_BUNDLE_CONFIG_FILE): { agy: string } {
  let raw = "";
  try {
    if (path) raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const table = Bun.TOML.parse(raw) as Record<string, unknown>;
  for (const key of Object.keys(table)) {
    if (key !== "agy") throw new ProviderError("incompatible", `${path}: unknown key \`${key}\``);
  }
  if (table.agy !== undefined && (typeof table.agy !== "string" || table.agy === "")) {
    throw new ProviderError("incompatible", `${path}: \`agy\` must be a nonempty string`);
  }
  return { agy: (table.agy as string | undefined) ?? "agy" };
}

/** `agy models` lists one row per model and effort, such as `gemini-4-neon-high<TAB>Gemini 4 Neon (High)`. */
export function parseModels(stdout: string) {
  const models = new Map<string, { id: string; display_name: string; reasoning_variants: string[] }>();
  for (const line of stdout.split("\n")) {
    const [id, name] = line.split("\t").map((s) => s.trim());
    if (!id || name === undefined) continue;
    const effort = /-(low|medium|high|xhigh)$/.exec(id)?.[1];
    const base = effort ? id.slice(0, -effort.length - 1) : id;
    const model = models.get(base) ?? { id: base, display_name: name.replace(/ \((Low|Medium|High|XHigh)\)$/, ""), reasoning_variants: [] };
    if (effort) model.reasoning_variants.push(effort);
    models.set(base, model);
  }
  return [...models.values()].map((m) => {
    const variants = EFFORTS.filter((e) => m.reasoning_variants.includes(e));
    return {
      ...m,
      reasoning_variants: variants,
      reasoning_default: variants.includes("high") ? "high" : undefined,
      tools: true,
      image_input: true,
    };
  });
}

async function listModels(agy: string) {
  const proc = Bun.spawn([agy, "models"], { cwd: tmpdir(), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`agy models exited with ${code}: ${err.trim().split("\n").slice(-3).join("\n")}`);
  return parseModels(out);
}

function wireError(err: unknown): { kind: string; message: string; status?: number } {
  if (err instanceof ProviderError) {
    return err.status === undefined
      ? { kind: err.kind, message: err.message }
      : { kind: err.kind, message: err.message, status: err.status };
  }
  return { kind: "transport", message: err instanceof Error ? err.message : String(err) };
}

export async function serve(): Promise<void> {
  let writes = Promise.resolve();
  const write = (frame: unknown) => {
    writes = writes.then(
      () => new Promise<void>((resolve, reject) =>
        process.stdout.write(`${JSON.stringify(frame)}\n`, (e) => (e ? reject(e) : resolve()))),
    );
    return writes;
  };
  let bridge: Promise<Bridge> | undefined;
  const getBridge = () =>
    (bridge ??= Bridge.create(loadConfig().agy, [process.execPath, process.argv[1], "mcp-relay"]));
  const streams = new Map<string, AbortController>();

  const handle = async (msg: Record<string, unknown>): Promise<boolean> => {
    const id = msg.id;
    const params = isRecord(msg.params) ? msg.params : {};
    const reply = (result: unknown) => (id === undefined ? undefined : write({ jsonrpc: "2.0", id, result }));
    const fail = (code: number, message: string) =>
      id === undefined ? undefined : write({ jsonrpc: "2.0", id, error: { code, message } });
    switch (msg.method) {
      case "initialize":
        if (params.protocol_version !== 1) {
          await fail(-32602, "Expected protocol_version 1");
          return false;
        }
        await reply({
          protocol_version: 1,
          plugin: { id: "agy", version: VERSION, kind: "bun" },
          hooks: [],
          tools: [],
          providers: [PROVIDER],
        });
        return false;
      case "shutdown":
        for (const c of streams.values()) c.abort();
        if (bridge) (await bridge).shutdown();
        await reply({});
        return true;
      case "provider/models":
        try {
          await reply({ auth: "credentialed", models: await listModels(loadConfig().agy), error: null });
        } catch (err) {
          await reply({ auth: "credentialed", models: [], error: { kind: "transport", message: wireError(err).message } });
        }
        return false;
      case "provider/stream_start": {
        const p = params as unknown as StreamStart;
        if (typeof p.stream_id !== "string" || typeof p.session !== "string" || typeof p.message !== "string" ||
            typeof p.model !== "string" || !Array.isArray(p.messages)) {
          await fail(-32602, "Invalid provider/stream_start params");
          return false;
        }
        p.tools ??= [];
        const controller = new AbortController();
        streams.set(p.stream_id, controller);
        await reply({ ok: true });
        const emit = async (events: WireEvent[]) => {
          await write({
            jsonrpc: "2.0",
            method: "provider/stream_event",
            params: { stream_id: p.stream_id, events },
          });
        };
        let error = null;
        try {
          await (await getBridge()).stream(p, emit, controller.signal);
        } catch (err) {
          error = wireError(err);
        }
        streams.delete(p.stream_id);
        await write({ jsonrpc: "2.0", method: "provider/stream_end", params: { stream_id: p.stream_id, error } });
        return false;
      }
      case "provider/stream_cancel":
        streams.get(params.stream_id as string)?.abort();
        await reply({ ok: true });
        return false;
      default:
        await fail(-32601, `Method not found: ${msg.method}`);
        return false;
    }
  };

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    // Streams and model discovery run concurrently; replies are serialized by `write`.
    void handle(msg).then((stop) => {
      if (stop) writes.then(() => process.exit(0));
    });
  }
  if (bridge) (await bridge).shutdown();
  await writes;
}

if (import.meta.main) {
  if (process.argv[2] === "mcp-relay") relay(process.argv[3], process.argv[4]);
  else await serve();
}
