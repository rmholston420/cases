/**
 * Observability bootstrap port (ADR: telemetry through OpenTelemetry).
 *
 * The concrete OTel SDK wiring (OTLP exporters, resources, semconv) lives
 * in the control plane's platform/telemetry adapter. This package exposes
 * the port so application code can depend on telemetry without importing
 * any @opentelemetry/* package, and a no-op implementation for tests.
 *
 * Structured logging rules (spec §S3* logging): never log API tokens,
 * authorization headers, full prompts/responses by default, raw private
 * reasoning, environment dumps, or secret-bearing command lines.
 */

export interface StructuredLogger {
  fatal(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  debug(msg: string, fields?: Record<string, unknown>): void;
  trace(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): StructuredLogger;
}

import type {
  Telemetry,
  TelemetryCounter,
  TelemetryGauge,
  TelemetryHistogram,
  TelemetryMeter,
  TelemetrySpan,
  TelemetryTracer,
  TelemetryUpDownCounter
} from "./telemetry.js";

export interface ObservabilityPort {
  /** Start exporters; must resolve before the HTTP listener opens. */
  start(): Promise<void>;
  /** Flush buffers and shut down exporters; must complete on shutdown. */
  shutdown(): Promise<void>;
  logger(): StructuredLogger;
  /**
   * The span + metric surface (spec §Observability). Callers use ONLY this —
   * no `@opentelemetry/*` import. When telemetry is disabled the calls are
   * inert no-ops (never throw).
   */
  telemetry(): Telemetry;
  /**
   * A handler that serves the live Prometheus exposition (spec §API
   * `GET /metrics`; ADR-0026) by writing to the raw HTTP response, or
   * `undefined` when telemetry is disabled (the route then answers an empty
   * 200). `request` is opaque here (node-free `unknown`) and `response` is a
   * structural subset of `node:http`'s `ServerResponse` (status code + content
   * type + body terminator), so this port stays free of any `node:*` import —
   * the adapter performs the node-type cast at the OTel boundary, and a real
   * `ServerResponse` satisfies the response shape.
   */
  metricsHandler(): ((request: unknown, response: HttpServerResponse) => void) | undefined;
}

/**
 * The structural `ServerResponse` surface the Prometheus handler writes to
 * (status code + content type + body terminator). Declared here, not imported
 * from `node:http`, to keep the observability port free of Node imports.
 */
export interface HttpServerResponse {
  statusCode: number;
  setHeader(name: string, value: string | number | readonly string[]): this;
  end(chunk?: string): void;
}

export interface ObservabilityOptions {
  readonly serviceName: string;
  readonly serviceVersion: string;
  readonly logLevel: string;
  readonly otelEnabled: boolean;
  readonly otlpEndpoint: string;
  readonly metricsEnabled: boolean;
}

/** No-op observability for tests and for otelEnabled=false. */
export class NoopObservability implements ObservabilityPort {
  private readonly root: StructuredLogger;

  constructor(
    private readonly options: ObservabilityOptions,
    sink?: (level: string, msg: string, fields?: Record<string, unknown>) => void
  ) {
    this.root = makeLogger(options, sink);
  }

  async start(): Promise<void> {}
  async shutdown(): Promise<void> {}
  logger(): StructuredLogger {
    return this.root;
  }
  /** Inert: no-op spans/metrics that never throw (telemetry disabled). */
  telemetry(): Telemetry {
    return NOOP_TELEMETRY;
  }
  /** Inert: no Prometheus reader (telemetry disabled) → the route answers empty. */
  metricsHandler(): ((request: unknown, response: HttpServerResponse) => void) | undefined {
    return undefined;
  }
}

/** The disabled-mode telemetry: every call is a no-op that never throws. */
const NOOP_TELEMETRY: Telemetry = (() => {
  const noopSpan: TelemetrySpan = {
    setAttribute: () => undefined,
    recordError: () => undefined,
    end: () => undefined
  };
  const tracer: TelemetryTracer = {
    // Run the callback with the inert span (sync or async), propagate the
    // result or rejection — mirrors the adapter's contract exactly.
    runInSpan(_name, _attributes, fn) {
      return fn(noopSpan);
    },
    // Detached open span for two-hook lifecycles (e.g. HTTP request/response):
    // the caller ends it later; the inert span's end() is a no-op that never throws.
    startSpan(_name, _attributes) {
      return noopSpan;
    }
  };
  const noopInstrument = { add: () => undefined, record: () => undefined };
  const meter: TelemetryMeter = {
    counter: () => noopInstrument as TelemetryCounter,
    histogram: () => noopInstrument as TelemetryHistogram,
    upDownCounter: () => noopInstrument as TelemetryUpDownCounter,
    gauge: () => noopInstrument as TelemetryGauge
  };
  return { tracer, meter };
})();

type Sink = ((level: string, msg: string, fields?: Record<string, unknown>) => void) | undefined;

function makeLogger(options: ObservabilityOptions, sink?: Sink): StructuredLogger {
  const threshold = levelRank(options.logLevel);
  function emit(
    self: Record<string, unknown>,
    level: string,
    msg: string,
    fields?: Record<string, unknown>
  ): void {
    if (levelRank(level) < threshold) return;
    const base = (self as { bindings?: Record<string, unknown> }).bindings ?? {};
    sink?.(level, msg, { ...base, ...fields });
  }
  const core: Record<string, unknown> = { bindings: {} };
  return {
    fatal: (m, f) => emit(core, "fatal", m, f),
    error: (m, f) => emit(core, "error", m, f),
    warn: (m, f) => emit(core, "warn", m, f),
    info: (m, f) => emit(core, "info", m, f),
    debug: (m, f) => emit(core, "debug", m, f),
    trace: (m, f) => emit(core, "trace", m, f),
    child: (bindings) => makeChild(options, sink, bindings)
  };
}

function makeChild(
  options: ObservabilityOptions,
  sink: Sink,
  bindings: Record<string, unknown>
): StructuredLogger {
  const threshold = levelRank(options.logLevel);
  function emit(level: string, msg: string, fields?: Record<string, unknown>): void {
    if (levelRank(level) < threshold) return;
    sink?.(level, msg, { ...bindings, ...fields });
  }
  return {
    fatal: (m, f) => emit("fatal", m, f),
    error: (m, f) => emit("error", m, f),
    warn: (m, f) => emit("warn", m, f),
    info: (m, f) => emit("info", m, f),
    debug: (m, f) => emit("debug", m, f),
    trace: (m, f) => emit("trace", m, f),
    child: (b) => makeChild(options, sink, { ...bindings, ...b })
  };
}

function levelRank(level: string): number {
  switch (level) {
    case "fatal":
      return 60;
    case "error":
      return 50;
    case "warn":
      return 40;
    case "info":
      return 30;
    case "debug":
      return 20;
    case "trace":
      return 10;
    default:
      return 30;
  }
}
