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

export interface ObservabilityPort {
  /** Start exporters; must resolve before the HTTP listener opens. */
  start(): Promise<void>;
  /** Flush buffers and shut down exporters; must complete on shutdown. */
  shutdown(): Promise<void>;
  logger(): StructuredLogger;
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
}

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
