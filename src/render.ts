/** Render hya transcript pieces as ACP prompt content. */

import type { Message, Part, ToolPartState } from "./types";

export type Block =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string };

/** agy truncates a prompt at about 190 KB, so longer input goes in several prompts. */
export const PROMPT_BYTES = 120 * 1024;

export function toolResultText(state: ToolPartState): { text: string; isError: boolean } {
  if (state.phase === "completed") {
    const out = state.output;
    if (typeof out === "string") return { text: out, isError: false };
    if (isRecord(out) && typeof out.output === "string") return { text: out.output, isError: false };
    return { text: JSON.stringify(out ?? null), isError: false };
  }
  if (state.phase === "error") return { text: state.message, isError: true };
  return { text: "(no result)", isError: true };
}

/** A user message as prompt blocks; images only when the route allows them. */
export function userBlocks(parts: readonly Part[], images: boolean): Block[] {
  const blocks: Block[] = [];
  for (const p of parts) {
    if (p.type === "text" && p.text.length > 0) blocks.push({ type: "text", text: p.text });
    else if (p.type === "media" && images && p.media_type.startsWith("image/")) {
      blocks.push({ type: "image", mimeType: p.media_type, data: p.data });
    } else if (p.type === "media") {
      blocks.push({ type: "text", text: `[attachment omitted: ${p.filename ?? p.media_type}]` });
    }
  }
  return blocks;
}

function historyEntry(m: Message): string {
  if (m.role === "system") return `<system>\n${m.content}\n</system>`;
  const lines: string[] = [];
  for (const p of m.parts) {
    if (p.type === "text" && p.text.length > 0) lines.push(p.text);
    else if (p.type === "media") lines.push(`[attachment: ${p.filename ?? p.media_type}]`);
    else if (p.type === "tool") {
      const result = toolResultText(p.state);
      lines.push(
        `<tool_call name="${p.name}">${JSON.stringify(p.state.input ?? {})}</tool_call>`,
        `<tool_result${result.isError ? ' error="true"' : ""}>\n${result.text}\n</tool_result>`,
      );
    }
  }
  return `<${m.role}>\n${lines.join("\n")}\n</${m.role}>`;
}

/**
 * The prompts that start a new agy session from a whole transcript: earlier messages as
 * history, then the latest user message. Every prompt but the last only delivers input.
 */
export function coldStart(messages: readonly Message[], images: boolean): Block[][] {
  const last = messages.at(-1);
  const trailingUser = last?.role === "user";
  const history = (trailingUser ? messages.slice(0, -1) : messages).map(historyEntry);
  const tail: Block[] = trailingUser
    ? userBlocks(last.parts, images)
    : [{ type: "text", text: "Continue from the conversation history and the latest tool results above." }];
  if (history.length === 0) return [tail];
  const text = `<conversation_history>\n${history.join("\n\n")}\n</conversation_history>`;
  return withParts(text, tail);
}

/** A new user message, split like a cold start when it is too long for one prompt. */
export function followUp(parts: readonly Part[], images: boolean): Block[][] {
  const blocks = userBlocks(parts, images);
  const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  if (Buffer.byteLength(text) <= PROMPT_BYTES) return [blocks];
  return withParts(text, blocks.filter((b) => b.type === "image"));
}

/** `text` in prompt-sized parts; the last one carries `tail`. */
function withParts(text: string, tail: Block[]): Block[][] {
  const chunks = split(text, PROMPT_BYTES);
  const n = chunks.length;
  if (n === 1) return [[{ type: "text", text: chunks[0] }, ...tail]];
  return chunks.map((chunk, i) =>
    i + 1 < n
      ? [{
          type: "text",
          text: `[Input part ${i + 1} of ${n}. Do not answer and do not call tools yet; reply only "ok".]\n\n${chunk}`,
        }]
      : [{ type: "text", text: `[Input part ${n} of ${n}.]\n\n${chunk}` }, ...tail],
  );
}

/** Split into pieces of at most `max` UTF-8 bytes, at character boundaries. */
export function split(s: string, max: number): string[] {
  const bytes = Buffer.from(s);
  const out: string[] = [];
  let start = 0;
  while (bytes.length - start > max) {
    let end = start + max;
    while ((bytes[end] & 0xc0) === 0x80) end--; // never cut inside a character
    out.push(bytes.subarray(start, end).toString());
    start = end;
  }
  out.push(bytes.subarray(start).toString());
  return out;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
