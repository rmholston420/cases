/**
 * AG-UI SSE frame decoding (ADR-0005, spec §Browser stream).
 *
 * Pure helpers: parse one SSE line-set into a typed frame, and classify
 * frames for the stream reducer. The control plane emits:
 *
 *   id: <run-sequence>
 *   event: <AG-UI event type>
 *   data: <single-line JSON>
 *
 * `data` is single-line JSON (mapper guarantee), so no cross-line data
 * buffering is required — only the standard empty-line frame separator.
 */

/** Telemetry CUSTOM frames emitted by the control plane. */
export interface TelemetryValue {
  readonly timeToFirstTokenMs?: number;
  readonly totalMs?: number;
  readonly tokensPerSecond?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
}

/** ADR-0013: per-message result (finish reason + reasoning flag). */
export interface MessageResultValue {
  readonly messageId: string;
  readonly finishReason: string;
  readonly reasoningActive: boolean;
}

export type AgUiFrame =
  | {
      readonly kind: "run-started";
      readonly id: number;
      readonly runId: string;
      /** ADR-0012: present when the control plane carries the prompt. */
      readonly userPrompt?: string;
    }
  | {
      readonly kind: "text-start";
      readonly id: number;
      readonly runId: string;
      readonly messageId: string;
    }
  | {
      readonly kind: "text-content";
      readonly id: number;
      readonly runId: string;
      readonly messageId: string;
      readonly delta: string;
    }
  | {
      readonly kind: "text-end";
      readonly id: number;
      readonly runId: string;
      readonly messageId: string;
    }
  | {
      readonly kind: "message-result";
      /** ADR-0013: id-less derived frame (never advances replay). */
      readonly id: number;
      readonly runId: string;
      readonly value: MessageResultValue;
    }
  | {
      readonly kind: "telemetry";
      readonly id: number;
      readonly runId: string;
      readonly value: TelemetryValue;
    }
  | {
      readonly kind: "run-finished";
      readonly id: number;
      readonly runId: string;
      readonly outcome: "success" | "cancelled" | (string & {});
    }
  | {
      readonly kind: "run-error";
      readonly id: number;
      readonly runId: string;
      readonly message: string;
      readonly code?: string;
    };

interface RunStartedData {
  readonly type: string;
  readonly runId: string;
  /** ADR-0012: the submitted prompt, for durable-replay conversation rebuild. */
  readonly metadata?: { readonly userPrompt?: unknown };
}

interface TextStartData {
  readonly type: string;
  readonly runId: string;
  readonly messageId: string;
}

interface TextContentData {
  readonly type: string;
  readonly runId: string;
  readonly messageId: string;
  readonly delta: string;
}

interface TextEndData {
  readonly type: string;
  readonly runId: string;
  readonly messageId: string;
}

interface CustomData {
  readonly type: string;
  readonly runId: string;
  readonly name: string;
  readonly value?: TelemetryValue | MessageResultValue;
}

interface RunFinishedData {
  readonly type: string;
  readonly runId: string;
  readonly result?: { readonly outcome?: string };
}

interface RunErrorData {
  readonly type: string;
  readonly runId: string;
  readonly message?: string;
  readonly code?: string;
}

/** Parse one completed SSE frame (event name + single-line JSON data). */
export function parseAgUiFrame(
  eventId: string | null,
  eventName: string,
  dataLine: string
): AgUiFrame | null {
  // Id-less derived frames (ADR-0013) carry no `id:` line — use -1 as the
  // "no replay position" marker.
  const id = eventId === null || eventId === "" ? -1 : Number.parseInt(eventId, 10);
  if (!Number.isFinite(id)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(dataLine);
  } catch {
    return null; // malformed upstream frame — treat as no-op
  }
  if (typeof raw !== "object" || raw === null) return null;

  switch (eventName) {
    case "RUN_STARTED": {
      const d = raw as RunStartedData;
      const prompt = d.metadata?.userPrompt;
      return {
        kind: "run-started",
        id,
        runId: d.runId,
        ...(typeof prompt === "string" ? { userPrompt: prompt } : {})
      };
    }
    case "TEXT_MESSAGE_START": {
      const d = raw as TextStartData;
      return { kind: "text-start", id, runId: d.runId, messageId: d.messageId };
    }
    case "TEXT_MESSAGE_CONTENT": {
      const d = raw as TextContentData;
      return { kind: "text-content", id, runId: d.runId, messageId: d.messageId, delta: d.delta };
    }
    case "TEXT_MESSAGE_END": {
      const d = raw as TextEndData;
      return { kind: "text-end", id, runId: d.runId, messageId: d.messageId };
    }
    case "CUSTOM": {
      const d = raw as CustomData;
      if (d.name === "cases.message.result") {
        const v = d.value as MessageResultValue | undefined;
        if (
          v === undefined ||
          typeof v.messageId !== "string" ||
          typeof v.finishReason !== "string" ||
          typeof v.reasoningActive !== "boolean"
        ) {
          return null;
        }
        return { kind: "message-result", id, runId: d.runId, value: v };
      }
      if (d.name !== "cases.telemetry") return null;
      return { kind: "telemetry", id, runId: d.runId, value: (d.value as TelemetryValue) ?? {} };
    }
    case "RUN_FINISHED": {
      const d = raw as RunFinishedData;
      return {
        kind: "run-finished",
        id,
        runId: d.runId,
        outcome: d.result?.outcome ?? "success"
      };
    }
    case "RUN_ERROR": {
      const d = raw as RunErrorData;
      return {
        kind: "run-error",
        id,
        runId: d.runId,
        message: d.message ?? "run failed",
        ...(d.code !== undefined ? { code: d.code } : {})
      };
    }
    default:
      return null;
  }
}

/** Frames that end the stream (the control plane closes after these). */
export function isTerminalFrame(frame: AgUiFrame): boolean {
  return frame.kind === "run-finished" || frame.kind === "run-error";
}

/**
 * Split a chunk of raw SSE bytes into completed frames.
 * A frame ends at the blank line. Heartbeat comments (`: ...`) carry no
 * event/data lines and yield nothing. Returns the completed frames and
 * any trailing partial (unterminated) line to carry into the next chunk.
 */
export function splitSseChunk(buffer: string): {
  frames: ReadonlyArray<{ id: string | null; event: string; data: string }>;
  rest: string;
} {
  const frames: Array<{ id: string | null; event: string; data: string }> = [];
  let rest = buffer;
  let sep: number;
  while ((sep = rest.indexOf("\n\n")) !== -1) {
    const block = rest.slice(0, sep);
    rest = rest.slice(sep + 2);
    let id: string | null = null;
    let event = "";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue; // heartbeat comment
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data = line.slice(5).trim();
    }
    if (event !== "" && data !== "") {
      frames.push({ id, event, data });
    }
  }
  return { frames, rest };
}
