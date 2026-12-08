/** A JSON-RPC client for an `agy acp` child process (Agent Client Protocol over stdio). */

import type { Subprocess } from "bun";
import { isRecord } from "./render";
import { ProviderError } from "./types";

export interface AcpHandlers {
  /** A `session/update` notification. */
  update(sessionId: string, update: Record<string, unknown>): void;
  /** `session/request_permission`: the optionId to select, or none to cancel. */
  permission(params: Record<string, unknown>): string | undefined;
  /** The process is gone; every later request fails. */
  exit(error: ProviderError): void;
}

type Pending = { resolve(v: unknown): void; reject(e: Error): void; method: string };

export class Acp {
  private readonly child: Subprocess<"pipe", "pipe", "pipe">;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private stderrTail = "";
  private dead: ProviderError | undefined;

  constructor(cmd: string[], cwd: string, private readonly handlers: AcpHandlers) {
    try {
      this.child = Bun.spawn(cmd, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    } catch (err) {
      throw new ProviderError("transport", `cannot run ${cmd[0]}: ${(err as Error).message}`);
    }
    void this.readStdout();
    void this.readStderr();
    void this.child.exited.then((code) => {
      const tail = this.stderrTail.trim().split("\n").slice(-5).join("\n");
      this.fail(new ProviderError("transport", `agy acp exited with ${code}${tail ? `: ${tail}` : ""}`));
    });
  }

  get alive(): boolean {
    return this.dead === undefined;
  }

  request(method: string, params: unknown): Promise<any> {
    if (this.dead) return Promise.reject(this.dead);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.dead) this.send({ jsonrpc: "2.0", method, params });
  }

  kill(): void {
    this.child.kill();
  }

  private send(frame: unknown): void {
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    this.child.stdin.flush();
  }

  private fail(error: ProviderError): void {
    if (this.dead) return;
    this.dead = error;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
    this.handlers.exit(error);
  }

  private async readStdout(): Promise<void> {
    let buf = "";
    const decoder = new TextDecoder();
    for await (const chunk of this.child.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.dispatch(JSON.parse(line));
      }
    }
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of this.child.stderr) {
      this.stderrTail = (this.stderrTail + decoder.decode(chunk, { stream: true })).slice(-4096);
    }
  }

  private dispatch(msg: Record<string, unknown>): void {
    const method = msg.method;
    if (typeof method !== "string") {
      const p = this.pending.get(msg.id as number);
      if (!p) return;
      this.pending.delete(msg.id as number);
      if (isRecord(msg.error)) {
        const detail = msg.error.data === undefined ? "" : ` (${JSON.stringify(msg.error.data)})`;
        p.reject(new ProviderError("transport", `agy ${p.method}: ${msg.error.message}${detail}`));
      } else p.resolve(msg.result);
      return;
    }
    const params = isRecord(msg.params) ? msg.params : {};
    if (method === "session/update" && isRecord(params.update)) {
      this.handlers.update(params.sessionId as string, params.update);
    } else if (method === "session/request_permission") {
      const optionId = this.handlers.permission(params);
      const outcome = optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId };
      this.send({ jsonrpc: "2.0", id: msg.id, result: { outcome } });
    } else if (msg.id !== undefined) {
      // The client declares no fs or terminal capabilities, so agy should not ask for them.
      this.send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  }
}
