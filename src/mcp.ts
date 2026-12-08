/**
 * hya's tools as an MCP server for agy. agy starts the MCP server as a child process
 * (`main.mjs mcp-relay <socket> <token>`), which relays stdio to a unix socket here; the
 * token names the hya session the connection serves.
 */

import { connect, createServer, type Server, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { isRecord } from "./render";
import type { ToolSchema } from "./types";

export interface McpCall {
  tool: ToolSchema;
  args: unknown;
  reply(text: string, isError: boolean): void;
}

export interface McpSession {
  /** Tools by the name agy sees. */
  tools: Map<string, ToolSchema>;
  call(call: McpCall): void;
}

/** Tool names agy and Gemini accept, with their hya tools. */
export function wireNames(tools: readonly ToolSchema[]): Map<string, ToolSchema> {
  const out = new Map<string, ToolSchema>();
  for (const tool of tools) {
    const base = tool.name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
    let name = base;
    for (let i = 2; out.has(name); i++) name = `${base}_${i}`;
    out.set(name, tool);
  }
  return out;
}

/**
 * Gemini rejects a whole request when any array schema lacks `items`, and agy sends every
 * tool with every request, so give such arrays an unconstrained item schema.
 */
export function withArrayItems(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withArrayItems);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) out[k] = withArrayItems(v);
  const type = schema.type;
  const array = type === "array" || (Array.isArray(type) && type.includes("array"));
  if (array && !("items" in schema)) out.items = {};
  return out;
}

export class McpHub {
  private readonly server: Server;
  private readonly sockets = new Map<string, Set<Socket>>();

  constructor(
    readonly path: string,
    private readonly lookup: (token: string) => McpSession | undefined,
  ) {
    this.server = createServer((socket) => this.accept(socket));
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.path, () => resolve());
    });
  }

  /** Disconnect a session's relays, which makes them exit. */
  drop(token: string): void {
    for (const s of this.sockets.get(token) ?? []) s.destroy();
    this.sockets.delete(token);
  }

  close(): void {
    for (const token of [...this.sockets.keys()]) this.drop(token);
    this.server.close();
  }

  private accept(socket: Socket): void {
    let token: string | undefined;
    const send = (frame: unknown) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(frame)}\n`);
    };
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => token && this.sockets.get(token)?.delete(socket));
    lines.on("line", (line) => {
      if (token === undefined) {
        token = line.trim();
        if (!this.lookup(token)) return void socket.destroy();
        let set = this.sockets.get(token);
        if (!set) this.sockets.set(token, (set = new Set()));
        set.add(socket);
        return;
      }
      if (!line.trim()) return;
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.id === undefined || typeof msg.method !== "string") return; // notifications, replies
      const session = this.lookup(token);
      if (!session) return void socket.destroy();
      const ok = (result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });
      const params = isRecord(msg.params) ? msg.params : {};
      switch (msg.method) {
        case "initialize":
          return ok({
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "hya", version: "1" },
          });
        case "ping":
          return ok({});
        case "tools/list":
          return ok({
            tools: [...session.tools].map(([name, t]) => ({
              name,
              description: t.description,
              inputSchema: withArrayItems(t.input_schema),
            })),
          });
        case "tools/call": {
          const tool = session.tools.get(params.name as string);
          if (!tool) {
            return ok({ content: [{ type: "text", text: `unknown tool ${params.name}` }], isError: true });
          }
          return session.call({
            tool,
            args: params.arguments ?? {},
            reply: (text, isError) => ok({ content: [{ type: "text", text }], isError }),
          });
        }
        default:
          return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      }
    });
  }
}

/** The MCP server process agy starts: stdio to the hub's socket. */
export function relay(path: string, token: string): void {
  const socket = connect(path);
  socket.write(`${token}\n`);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on("close", () => process.exit(0));
  socket.on("error", (err) => {
    console.error(`hya-agy relay: ${err.message}`);
    process.exit(1);
  });
}
