/**
 * Active-stream state for the conversation pane (task 8.5).
 *
 * Spec §State management: a slice-local reducer owns active-stream state;
 * server-owned run truth (the /runs list) supersedes it. The reducer is
 * pure and deterministic — the same frame sequence (live or replayed)
 * yields the same state, which is what makes reload-replay correct.
 */
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import type { AgUiFrame, MessageResultValue, TelemetryValue } from "./agui.js";
import { openRunEvents } from "./stream.js";

export interface StreamMessage {
  readonly messageId: string;
  readonly content: string;
  readonly completed: boolean;
  readonly result?: MessageResultValue;
}

export type StreamPhase =
  | "idle" // nothing to show for this run yet
  | "replaying" // reconstructing from durable events (reload path)
  | "streaming" // live deltas arriving
  | "cancelling" // cancel requested, awaiting terminal frame
  | "completed" // terminal success
  | "cancelled" // terminal cancelled
  | "failed" // terminal error (upstream failure surfaced to browser)
  | "error"; // transport error (control plane unreachable, etc.)

export interface StreamState {
  readonly phase: StreamPhase;
  readonly userPrompt?: string;
  readonly messages: readonly StreamMessage[];
  readonly telemetry?: TelemetryValue;
  readonly errorMessage?: string;
}

export type Action =
  | { type: "reset"; phase?: "idle" | "replaying" }
  | { type: "frame"; frame: AgUiFrame }
  | { type: "cancel-requested" }
  | { type: "transport-error"; message: string };

const INITIAL: StreamState = { phase: "idle", messages: [] };

/** Append a content delta to a message (creating it on first delta). */
function appendDelta(
  messages: readonly StreamMessage[],
  messageId: string,
  delta: string
): StreamMessage[] {
  const idx = messages.findIndex((m) => m.messageId === messageId);
  if (idx === -1) {
    return [...messages, { messageId, content: delta, completed: false }];
  }
  const next = messages.slice();
  next[idx] = { ...messages[idx]!, content: messages[idx]!.content + delta };
  return next;
}

function markCompleted(messages: readonly StreamMessage[], messageId: string): StreamMessage[] {
  return messages.map((m) => (m.messageId === messageId ? { ...m, completed: true } : m));
}

function withResult(
  messages: readonly StreamMessage[],
  messageId: string,
  result: MessageResultValue
): StreamMessage[] {
  return messages.map((m) => (m.messageId === messageId ? { ...m, completed: true, result } : m));
}

/**
 * Pure reducer: one frame (or control action) in, state out. Live and
 * replayed frames are indistinguishable here — replay correctness falls
 * out of determinism. Terminal phases are sticky.
 */
export function reduceStream(state: StreamState, action: Action): StreamState {
  switch (action.type) {
    case "reset":
      return { phase: action.phase ?? "idle", messages: [] };
    case "transport-error":
      return { ...state, phase: "error", errorMessage: action.message };
    case "cancel-requested":
      // Only meaningful while the stream is live; terminal phases stick.
      if (state.phase === "streaming" || state.phase === "replaying" || state.phase === "idle") {
        return { ...state, phase: "cancelling" };
      }
      return state;
    case "frame": {
      const f = action.frame;
      switch (f.kind) {
        case "run-started": {
          const phase: StreamPhase =
            state.phase === "replaying" || state.phase === "cancelling" ? state.phase : "streaming";
          if (typeof f.userPrompt === "string") {
            return { ...state, phase, userPrompt: f.userPrompt };
          }
          return { ...state, phase };
        }
        case "text-start": {
          const phase: StreamPhase = state.phase === "idle" ? "streaming" : state.phase;
          return { ...state, phase };
        }
        case "text-content": {
          const phase: StreamPhase = state.phase === "idle" ? "streaming" : state.phase;
          return { ...state, phase, messages: appendDelta(state.messages, f.messageId, f.delta) };
        }
        case "text-end":
          return { ...state, messages: markCompleted(state.messages, f.messageId) };
        case "message-result":
          return { ...state, messages: withResult(state.messages, f.value.messageId, f.value) };
        case "telemetry":
          return { ...state, telemetry: f.value };
        case "run-finished":
          return { ...state, phase: f.outcome === "cancelled" ? "cancelled" : "completed" };
        case "run-error":
          return {
            ...state,
            phase: state.phase === "cancelling" ? "cancelled" : "failed",
            errorMessage: f.message
          };
      }
    }
  }
}

export interface UseRunStream {
  readonly state: StreamState;
  /** True while a frame has arrived but the terminal frame has not. */
  readonly active: boolean;
  /** Fire the Cancel button: abort the SSE link (disconnect → cancel). */
  readonly requestCancel: () => void;
}

/**
 * Stream the selected run's events into the slice-local reducer.
 *
 * `initialReplay` seeds the phase: true when the run was already
 * terminal at selection (reload reconstruction), false for a live run.
 * The Cancel button aborts the SSE connection; the control plane's
 * disconnect mandate then cancels the run (spec §Cancellation, Slice 1
 * default policy).
 */
export function useRunStream(runId: string | null, initialReplay: boolean): UseRunStream {
  const [state, dispatch] = useReducer(reduceStream, INITIAL);
  const controllerRef = useRef<AbortController | null>(null);
  // Read the replay hint at stream start without making it a reactive dep
  // (it is derived from run status at selection time and stable per run).
  const replayHintRef = useRef(initialReplay);
  useEffect(() => {
    replayHintRef.current = initialReplay;
  }, [initialReplay]);

  useEffect(() => {
    dispatch({ type: "reset", phase: replayHintRef.current ? "replaying" : "idle" });
    if (runId === null) {
      controllerRef.current = null;
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    openRunEvents(
      runId,
      {
        onFrame: (frame) => dispatch({ type: "frame", frame }),
        onError: (err) => dispatch({ type: "transport-error", message: err.message })
      },
      controller.signal
    );
    return () => {
      controller.abort();
    };
  }, [runId]);

  const requestCancel = useCallback(() => {
    dispatch({ type: "cancel-requested" });
    controllerRef.current?.abort();
  }, []);

  const active =
    state.phase === "streaming" ||
    state.phase === "replaying" ||
    state.phase === "cancelling" ||
    state.phase === "idle";

  // Stable object identity while state/active are unchanged, so consumers
  // (the runs context memo) do not recompute on every render.
  return useMemo(() => ({ state, active, requestCancel }), [state, active, requestCancel]);
}
