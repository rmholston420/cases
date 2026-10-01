/**
 * SSE frame construction/fragmentation for tests (spec §llama.cpp adapter
 * → Streaming parser: arbitrary byte boundaries, split frames, multiple
 * frames per chunk, CRLF/LF, comments, [DONE]).
 *
 * `frame()` produces a wire-format SSE frame; `fragments()` re-slices a
 * stream of frames at arbitrary byte offsets to simulate network chunking.
 */

export interface SseFrame {
  readonly event?: string;
  readonly data: string;
  readonly id?: string;
}

/** Encode one SSE frame (LF line endings). */
export function frame(f: SseFrame, eol: "\n" | "\r\n" = "\n"): string {
  let out = "";
  if (f.id !== undefined) out += `id: ${f.id}${eol}`;
  if (f.event !== undefined) out += `event: ${f.event}${eol}`;
  // data fields split on newlines per the SSE spec
  for (const line of f.data.split("\n")) {
    out += `data: ${line}${eol}`;
  }
  out += eol;
  return out;
}

/**
 * Re-slice concatenated frames into chunks of `chunkSize` bytes.
 * `offset` shifts the cut points so frames split at varied boundaries.
 */
export function fragmentFrames(
  frames: readonly SseFrame[],
  chunkSize: number,
  offset = 0
): string[] {
  const all = frames.map((f) => frame(f)).join("");
  const chunks: string[] = [];
  let pos = 0;
  let size = offset;
  while (pos < all.length) {
    size = size === 0 ? chunkSize : size;
    const next = Math.min(all.length, pos + size);
    chunks.push(all.slice(pos, next));
    pos = next;
    size = chunkSize;
  }
  return chunks;
}

/** A chat-completion SSE data payload (OpenAI-compatible shape). */
export function chatChunk(payload: Record<string, unknown>): string {
  return JSON.stringify({ object: "chat.completion.chunk", ...payload });
}

export const DONE_SENTINEL = "[DONE]";

/**
 * Feed a string stream through `onChunk` the way a socket would: each
 * element of `chunks` is one network chunk.
 */
export async function* chunkStream(chunks: readonly string[]): AsyncIterable<string> {
  for (const c of chunks) {
    yield c;
  }
}
