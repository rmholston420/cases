/**
 * AG-UI SSE client (ADR-0005, spec §Browser stream + §Replay).
 *
 * One GET to `/api/v1/runs/:runId/events` handles both live streaming and
 * reload-replay: the control plane replays stored events, then live-tails
 * new ones, and closes the stream after the terminal event. Opening with
 * `Last-Event-ID: 0` therefore reconstructs a completed run on reload and
 * streams an active run live — one code path for both (spec §Replay:
 * "reconnect reconstructs active state from durable events").
 *
 * Fetch (not EventSource) so we own the lifecycle: EventSource would
 * auto-reconnect after the server closes a terminal stream, looping.
 */
import { isTerminalFrame, parseAgUiFrame, splitSseChunk, type AgUiFrame } from "./agui.js";

export interface RunEventCallbacks {
  /** Called for every parsed frame, in order. */
  onFrame: (frame: AgUiFrame) => void;
  /** Stream ended after a terminal frame (normal completion). */
  onClose?: () => void;
  /** Transport/HTTP error (control plane down, 4xx/5xx, malformed). */
  onError?: (error: Error) => void;
}

/**
 * Open the SSE stream for a run and deliver parsed frames.
 *
 * Resolves to a teardown function; also stops on `signal` abort or after
 * the terminal frame. Replay always starts from sequence 0 (a run is
 * short-lived; there is no reconnect window to preserve).
 */
export function openRunEvents(
  runId: string,
  callbacks: RunEventCallbacks,
  signal: AbortSignal
): void {
  void (async () => {
    let res: Response;
    try {
      res = await fetch(`/api/v1/runs/${encodeURIComponent(runId)}/events`, {
        headers: { accept: "text/event-stream", "Last-Event-ID": "0" },
        signal
      });
    } catch (err) {
      if (signal.aborted) return;
      callbacks.onError?.(err instanceof Error ? err : new Error("SSE connect failed"));
      return;
    }

    if (!res.ok || res.body === null) {
      callbacks.onError?.(new Error(`events stream: HTTP ${res.status}`));
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let closed = false;
    const finish = (): void => {
      if (closed) return;
      closed = true;
      void reader.cancel().catch(() => undefined);
      callbacks.onClose?.();
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const { frames, rest } = splitSseChunk(buffer);
        buffer = rest;
        for (const frame of frames) {
          const parsed = parseAgUiFrame(frame.id, frame.event, frame.data);
          if (parsed === null) continue;
          callbacks.onFrame(parsed);
          if (isTerminalFrame(parsed)) {
            finish();
            return;
          }
        }
      }
      // Stream ended without a terminal frame (server closed early).
      finish();
    } catch (err) {
      if (signal.aborted) return; // local abort is not an error
      callbacks.onError?.(err instanceof Error ? err : new Error("SSE read failed"));
    }
  })();
}
