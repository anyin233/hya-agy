/** The parts of hya's process-provider wire protocol this bundle uses. */

export type ToolPartState =
  | { phase: "pending" | "running"; input: unknown }
  | { phase: "completed"; input: unknown; output: unknown; time_ms: number }
  | { phase: "error"; input: unknown; message: string; value?: unknown };

export type Part =
  | { type: "text"; id: string; text: string }
  | { type: "reasoning"; id: string; text: string }
  | { type: "media"; id: string; media_type: string; data: string; filename?: string }
  | { type: "tool"; id: string; call_id: string; name: string; state: ToolPartState };

export type Message =
  | { role: "user"; id: string; parts: Part[] }
  | { role: "assistant"; id: string; parts: Part[] }
  | { role: "system"; id: string; content: string };

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface StreamStart {
  stream_id: string;
  session: string;
  message: string;
  model: string;
  system?: string | null;
  messages: Message[];
  tools: ToolSchema[];
  reasoning_effort?: ReasoningEffort | null;
  images?: boolean;
}

export interface TokenUsage {
  input: number;
  output: number;
  reasoning: number;
  cache_read: number;
  cache_write: number;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "cancelled" | "error";

/** Canonical hya events; `session` and `message` are filled in by the emitter. */
export type Event =
  | { type: "text_start" | "text_end" | "reasoning_start" | "reasoning_end"; part: string }
  | { type: "text_delta" | "reasoning_delta"; part: string; delta: string }
  | { type: "tool_input_start"; part: string; call: string; name: string }
  | { type: "tool_input_delta"; part: string; call: string; name: string; delta: string }
  | { type: "tool_call_requested"; part: string; call: string; name: string; input: unknown }
  | { type: "message_finished"; role: "assistant"; finish: FinishReason; tokens?: TokenUsage };

export type WireErrorKind = "http_status" | "transport" | "stream_interrupted" | "incompatible";

export class ProviderError extends Error {
  constructor(
    readonly kind: WireErrorKind,
    message: string,
    /** The HTTP status of an `http_status` error. */
    readonly status?: number,
  ) {
    super(message);
  }
}
