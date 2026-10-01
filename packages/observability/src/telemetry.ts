/**
 * Telemetry port (spans + metrics) — OTel-agnostic (spec §Observability).
 *
 * This is the port's promised "spans/metrics" surface, defined WITHOUT
 * `@opentelemetry/*` so the `@cases/observability` package stays a dependency-
 * free contract and application code can depend on telemetry without importing
 * the SDK. The concrete OpenTelemetry adapter implements it against the global
 * providers; when the SDK is off the same calls no-op through the global
 * no-op proxies (the adapter reuses `@opentelemetry/api` singletons).
 *
 * Logging rules (spec §Structured logs) still apply to anything a caller
 * passes as an attribute or field: never API tokens, authorization headers,
 * full prompts/responses by default, raw private reasoning, environment dumps,
 * or secret-bearing command lines.
 */

/** Attribute values: scalars only (spec attribute allow-list values). */
export type TelemetryAttributeValue = string | number | boolean;

/** A span in flight. Values are scalars only; no prompt/response content. */
export interface TelemetrySpan {
  /**
   * Record a structured, human-safe attribute. Keys use the spec attribute
   * allow-list (`cases.run.id`, `cases.model.id`, `gen_ai.usage.*`, …).
   */
  setAttribute(key: string, value: TelemetryAttributeValue): void;
  /** Record a failure and mark the span as an error (status ERROR). */
  recordError(error: unknown): void;
  /** End the span. (The tracer's `runInSpan` calls this for you.) */
  end(): void;
}

/**
 * Open a span and run a callback with it ACTIVE (in the current context).
 *
 * The span is the child of the active span (if any) at call time, is exported
 * on the parent's schedule, and is ended exactly once — whether `fn` is
 * sync, async, returns, or throws (a throwing `fn` is re-thrown after the
 * span is ended). This is the only span entry point application code should
 * use: it is the async-safe primitive (an explicit end after the callback
 * settles, so an async span spans its full awaited duration).
 */
export interface TelemetryTracer {
  runInSpan(
    name: string,
    attributes: Record<string, TelemetryAttributeValue>,
    fn: (span: TelemetrySpan) => unknown
  ): unknown;
  /**
   * Open a span and hand it back OPEN, for the caller to end later (via
   * `span.end()`). Unlike `runInSpan`, the span is NOT ended by the tracer and
   * NOT activated in the ambient context — it stays a detached, in-flight span
   * the caller holds. Use this for spans whose lifecycle is split across two
   * separate call sites (e.g. an HTTP request that opens in an `onRequest`
   * hook and closes in an `onResponse` hook). Set the initial attributes
   * up-front; add more (e.g. `status_code`, `cases.run.id`) before `end()`.
   */
  startSpan(name: string, attributes: Record<string, TelemetryAttributeValue>): TelemetrySpan;
}

/** A monotonically-increasing counter (e.g. `cases_runs_requested_total`). */
export interface TelemetryCounter {
  add(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

/** A value distribution (e.g. `cases_run_duration_seconds`). */
export interface TelemetryHistogram {
  record(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

/** A counter that may go up or down (e.g. `cases_runs_queued`). */
export interface TelemetryUpDownCounter {
  add(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

/** A single observable value (e.g. `cases_runs_active`). */
export interface TelemetryGauge {
  record(value: number, attributes?: Record<string, TelemetryAttributeValue>): void;
}

/**
 * Create long-lived instruments. The meter name/version identify the
 * instrumenting code (one scope per control plane); attributes are applied
 * per measurement. Instrument names are the spec `cases_*` names.
 */
export interface TelemetryMeter {
  counter(name: string, opts?: { description?: string; unit?: string }): TelemetryCounter;
  histogram(name: string, opts?: { description?: string; unit?: string }): TelemetryHistogram;
  upDownCounter(
    name: string,
    opts?: { description?: string; unit?: string }
  ): TelemetryUpDownCounter;
  gauge(name: string, opts?: { description?: string; unit?: string }): TelemetryGauge;
}

/** The span + metric surface of an `ObservabilityPort`. */
export interface Telemetry {
  readonly tracer: TelemetryTracer;
  readonly meter: TelemetryMeter;
}
