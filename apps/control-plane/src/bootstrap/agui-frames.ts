/**
 * AG-UI SSE frame mapper (ADR-0005, spec §Browser stream).
 *
 * Maps durable journal events to AG-UI transport events. Pure and
 * synchronous: no I/O, no clock. The SSE route (bootstrap layer)
 * sequences replay + live tail; this module only shapes frames.
 *
 * Wire format per frame: `id: <run-sequence>` (the journal sequence —
 * the SSE Last-Event-ID token), `event: <AG-UI event type>`, and
 * single-line JSON `data`.
 *
 * Invariants:
 * - Every mapped frame carries the run id (AG-UI requires it on
 *   RUN_STARTED / RUN_FINISHED / RUN_ERROR).
 * - The model's raw reasoning is never emitted (it never enters the
 *   journal; `reasoningActive` metadata is a boolean flag only).
 * - Unmapped event types (audit, algedonic) produce no frame — they
 *   are journal-only for Slice 1.
 */
import { EventType } from "@ag-ui/core";
import type { StoredEvent } from "@cases/event-journal";

/** One SSE frame: named event, single-line JSON payload, id = journal sequence. */
export interface AgUiFrame {
  readonly id: number;
  readonly event: string;
  readonly data: string;
}

interface RunRequestedEvent {
  mandate?: {
    userPrompt?: unknown;
  };
}

interface MessageStartedEvent {
  messageId: string;
}

interface MessageContentEvent {
  messageId: string;
  text: string;
}

interface UsageEvent {
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens?: number;
  };
}

interface TimingEvent {
  timings: {
    timeToFirstTokenMs: number;
    totalMs?: number;
    tokensPerSecond?: number;
  };
}

interface FailedEvent {
  errorCode: string;
  safeSummary?: string;
}

/** True for journal event types that end the SSE stream (spec §Replay). */
export function isTerminalEventType(type: string): boolean {
  return (
    type === "cases.run.completed.v1" ||
    type === "cases.run.cancelled.v1" ||
    type === "cases.run.failed.v1"
  );
}

/**
 * Map one stored journal event to an AG-UI frame, or null when the event
 * has no browser-facing transport form (admission, lease/step, audit,
 * algedonic, rejection metadata).
 *
 * `emitRunStarted`: pass false once RUN_STARTED has already been sent for
 * the stream (replay of an already-started run) so the close never
 * re-emits it.
 */
export function mapToAgUiFrame(
  stored: Pick<StoredEvent, "sequence" | "type" | "data" | "runId">,
  emitRunStarted = true
): AgUiFrame | null {
  const { sequence, type, data, runId } = stored;

  switch (type) {
    case "cases.run.requested.v1": {
      if (!emitRunStarted) return null;
      const payload = data as RunRequestedEvent;
      const prompt = payload.mandate?.userPrompt;
      return {
        id: sequence,
        event: EventType.RUN_STARTED,
        data: JSON.stringify({
          type: EventType.RUN_STARTED,
          runId,
          // ADR-0012: the prompt is needed by the GUI to reconstruct the
          // conversation from a durable replay (spec §User workflow 9–10).
          ...(typeof prompt === "string" && prompt.length > 0
            ? { metadata: { userPrompt: prompt } }
            : {})
        })
      };
    }

    case "cases.message.started.v1": {
      const payload = data as MessageStartedEvent;
      return {
        id: sequence,
        event: EventType.TEXT_MESSAGE_START,
        data: JSON.stringify({
          type: EventType.TEXT_MESSAGE_START,
          runId,
          messageId: payload.messageId,
          role: "assistant"
        })
      };
    }

    case "cases.message.content-appended.v1": {
      const payload = data as MessageContentEvent;
      return {
        id: sequence,
        event: EventType.TEXT_MESSAGE_CONTENT,
        data: JSON.stringify({
          type: EventType.TEXT_MESSAGE_CONTENT,
          runId,
          messageId: payload.messageId,
          delta: payload.text
        })
      };
    }

    case "cases.message.completed.v1": {
      const payload = data as MessageStartedEvent;
      return {
        id: sequence,
        event: EventType.TEXT_MESSAGE_END,
        data: JSON.stringify({
          type: EventType.TEXT_MESSAGE_END,
          runId,
          messageId: payload.messageId
        })
      };
    }

    case "cases.inference.usage-recorded.v1": {
      const payload = data as UsageEvent;
      return {
        id: sequence,
        event: EventType.CUSTOM,
        data: JSON.stringify({
          type: EventType.CUSTOM,
          runId,
          name: "cases.telemetry",
          value: {
            inputTokens: payload.usage.inputTokens,
            outputTokens: payload.usage.outputTokens,
            ...(payload.usage.totalTokens !== undefined
              ? { totalTokens: payload.usage.totalTokens }
              : {})
          }
        })
      };
    }

    case "cases.inference.timing-recorded.v1": {
      const payload = data as TimingEvent;
      return {
        id: sequence,
        event: EventType.CUSTOM,
        data: JSON.stringify({
          type: EventType.CUSTOM,
          runId,
          name: "cases.telemetry",
          value: {
            timeToFirstTokenMs: payload.timings.timeToFirstTokenMs,
            ...(payload.timings.totalMs !== undefined ? { totalMs: payload.timings.totalMs } : {}),
            ...(payload.timings.tokensPerSecond !== undefined
              ? { tokensPerSecond: payload.timings.tokensPerSecond }
              : {})
          }
        })
      };
    }

    case "cases.run.completed.v1":
      return {
        id: sequence,
        event: EventType.RUN_FINISHED,
        data: JSON.stringify({
          type: EventType.RUN_FINISHED,
          runId,
          result: { outcome: "success" }
        })
      };

    case "cases.run.cancelled.v1":
      return {
        id: sequence,
        event: EventType.RUN_FINISHED,
        data: JSON.stringify({
          type: EventType.RUN_FINISHED,
          runId,
          result: { outcome: "cancelled" }
        })
      };

    case "cases.run.failed.v1": {
      const payload = data as FailedEvent;
      return {
        id: sequence,
        event: EventType.RUN_ERROR,
        data: JSON.stringify({
          type: EventType.RUN_ERROR,
          runId,
          message: payload.safeSummary ?? "run failed",
          code: payload.errorCode
        })
      };
    }

    // Journal-only for Slice 1: admission, lease, audit, algedonic.
    default:
      return null;
  }
}
