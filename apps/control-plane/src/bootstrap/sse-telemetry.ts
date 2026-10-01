/**
 * SSE telemetry (spec §Observability: `cases.stream.publish` span +
 * `cases_sse_*` metrics) — a small, composition-layer helper.
 *
 * The SSE replay/tail route (run-routes.ts) is the only caller. It opens a
 * `cases.stream.publish` span when a stream connection opens and closes it
 * (recording the terminal status + frame count) when the stream ends — for
 * BOTH the normal end (terminal event seen → `closeStream`) and the
 * disconnect path (`onDisconnect`). Because the SSE route calls
 * `reply.hijack()` (which bypasses Fastify's `onResponse` hook), the span
 * must be closed by the route itself, not a global hook — the same
 * "close off the raw socket" reasoning as the HTTP lane (ADR-0023).
 *
 * This lives in `bootstrap/` (the composition layer) and may import the
 * canonical `@cases/observability` `Telemetry` port directly — application
 * code never imports `@opentelemetry/*`. When `telemetry` is absent (shell /
 * unit paths) every call is inert, so the route stays unchanged.
 *
 * Metrics (spec §Observability):
 *   - `cases_sse_connections_active`  — up-down counter; +1 on open, −1 on
 *     close (one gauge-shaped measurement per event; OTel 0.222 has no
 *     synchronous gauge, so an up-down counter is the portable gauge).
 *   - `cases_sse_reconnections_total` — counter; +1 when a client resumes a
 *     stream with a `Last-Event-ID` (a reconnection, spec §Replay).
 */
import type {
  Telemetry,
  TelemetrySpan,
  TelemetryUpDownCounter,
  TelemetryCounter
} from "@cases/observability";

export interface SseTelemetry {
  /** Open a stream span; returns the open handle to close later. */
  publish(): TelemetrySpan;
  /** Increment the active-connections gauge and, if `reconnected`, the counter. */
  connectionOpen(runId: string, reconnected: boolean): void;
  /** Decrement the active-connections gauge and end the span. */
  connectionClose(span: TelemetrySpan, runId: string, status: string, framesSent: number): void;
}

/** Instruments + close logic. Instruments are created up-front. */
class SseTelemetryImpl implements SseTelemetry {
  private readonly active: TelemetryUpDownCounter;
  private readonly reconnects: TelemetryCounter;

  constructor(private readonly telemetry: Telemetry) {
    this.active = telemetry.meter.upDownCounter("cases_sse_connections_active", {
      description: "SSE stream connections currently open",
      unit: "connections"
    });
    this.reconnects = telemetry.meter.counter("cases_sse_reconnections_total", {
      description: "SSE streams opened with a Last-Event-ID (client reconnection)"
    });
  }

  publish(): TelemetrySpan {
    return this.telemetry.tracer.startSpan("cases.stream.publish", {});
  }

  connectionOpen(runId: string, reconnected: boolean): void {
    this.active.add(1, { "cases.run.id": runId });
    if (reconnected) {
      this.reconnects.add(1, { "cases.run.id": runId });
    }
  }

  connectionClose(span: TelemetrySpan, runId: string, status: string, framesSent: number): void {
    span.setAttribute("cases.run.id", runId);
    span.setAttribute("cases.stream.status", status);
    span.setAttribute("cases.stream.frames_sent", framesSent);
    span.end();
    this.active.add(-1, { "cases.run.id": runId });
  }
}

/** Inert surface for shell / unit paths (no telemetry wired). */
export const NOOP_SSE_TELEMETRY: SseTelemetry = {
  publish(): TelemetrySpan {
    return {
      setAttribute: () => undefined,
      recordError: () => undefined,
      end: () => undefined
    };
  },
  connectionOpen: () => undefined,
  connectionClose: () => undefined
};

/** Build the SSE telemetry surface (or the inert NOOP when `telemetry` is absent). */
export function createSseTelemetry(telemetry: Telemetry | undefined): SseTelemetry {
  return telemetry === undefined ? NOOP_SSE_TELEMETRY : new SseTelemetryImpl(telemetry);
}
