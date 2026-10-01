/**
 * Run-slice telemetry port (spans + metrics) — slice-local structural mirror.
 *
 * The canonical telemetry contract lives in `@cases/observability`
 * (G4c1, ADR-0019). But the run slice's application layer must not import any
 * FRAMEWORK package or `@cases/observability` (depcruise `core-no-framework`)
 * — the same rule that keeps it off `@opentelemetry/*` and `@cases/event-journal`'s
 * concrete deps. So this file declares the telemetry surface the orchestrator
 * actually uses, STRUCTURALLY: the concrete adapter's `ObservabilityPort.
 * telemetry()` satisfies it at the composition root, exactly like
 * `TerminalAuditPort` is satisfied by `AuditCompletionService`.
 *
 * Shapes mirror `@cases/observability`'s `Telemetry*` types one-for-one so
 * structural compatibility is exact; if the canonical surface grows, mirror it
 * here (or narrow it — this port only needs what the run lane instruments).
 *
 * Logging rules (spec §Structured logs) still apply to any attribute passed:
 * never API tokens, auth headers, full prompts/responses, raw private
 * reasoning, environment dumps, or secret-bearing command lines.
 */

/** Attribute values: scalars only (spec attribute allow-list values). */
export type TelemetryAttributeValue = string | number | boolean;

/** A span in flight (inert in the NOOP fallback). */
export interface TelemetrySpan {
  setAttribute(key: string, value: TelemetryAttributeValue): void;
  recordError(error: unknown): void;
  end(): void;
}

export interface TelemetryTracer {
  runInSpan(
    name: string,
    attributes: Record<string, TelemetryAttributeValue>,
    fn: (span: TelemetrySpan) => unknown
  ): unknown;
}

export interface TelemetryCounter {
  add(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

export interface TelemetryHistogram {
  record(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

export interface TelemetryUpDownCounter {
  add(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

export interface TelemetryGauge {
  record(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

export interface TelemetryMeter {
  counter(name: string, opts?: { description?: string; unit?: string }): TelemetryCounter;
  histogram(name: string, opts?: { description?: string; unit?: string }): TelemetryHistogram;
  upDownCounter(
    name: string,
    opts?: { description?: string; unit?: string }
  ): TelemetryUpDownCounter;
  gauge(name: string, opts?: { description?: string; unit?: string }): TelemetryGauge;
}

/** The span + metric surface of an `ObservabilityPort` (run-lane view). */
export interface RunTelemetry {
  readonly tracer: TelemetryTracer;
  readonly meter: TelemetryMeter;
}

/**
 * Inert telemetry for tests (and any consumer without a live adapter). Every
 * call is a no-op; `runInSpan` still runs `fn` and returns its result so a
 * span-wrapped promise resolves/rejects exactly as the un-wrapped one would.
 */
const NOOP_SPAN: TelemetrySpan = {
  setAttribute: () => undefined,
  recordError: () => undefined,
  end: () => undefined
};

export const NOOP_TELEMETRY: RunTelemetry = {
  tracer: {
    runInSpan(_name, _attributes, fn) {
      return fn(NOOP_SPAN);
    }
  },
  meter: {
    counter: () => ({ add: () => undefined }),
    histogram: () => ({ record: () => undefined }),
    upDownCounter: () => ({ add: () => undefined }),
    gauge: () => ({ record: () => undefined })
  }
};
