/**
 * Concrete OpenTelemetry adapter (spec §Observability).
 *
 * This is the "platform/telemetry adapter" that `@cases/observability`'s
 * port doc comment promises: it wires the OTel Node SDK (OTLP-HTTP trace +
 * metric exporters, a service resource, semconv service.name/version) to the
 * `ObservabilityPort` the rest of the app depends on. It lives in an
 * `adapters/` directory so the hexagonal depcruise rule
 * (`only-bootstrap-wires-adapters`) is satisfied — only `composition.ts`
 * instantiates it, and application code never imports `@opentelemetry/*`.
 *
 * Two deliberate robustness rules (spec §Observability + §Shutdown):
 *   - `start()` must resolve before the HTTP listener opens (the port
 *     contract). The OTel SDK registers global tracer/meter providers
 *     synchronously; export I/O happens on background timers, so `start()`
 *     never blocks on a (possibly absent) collector.
 *   - `shutdown()` MUST NOT throw. The SDK's flush rejects if the collector
 *     is unreachable; a telemetry flush failure must never fail the process
 *     or abort the in-flight run drain — it is logged and swallowed.
 *
 * Structured logs (spec §Structured logs): every record is one JSON line —
 * `{ timestamp, level, service, version, message, runId?, correlationId?,
 * traceId?, spanId?, component }` — with `traceId`/`spanId` auto-enriched
 * from the active OTel span when one is in scope. Callers are responsible
 * for the §S3* logging rules (never put API tokens, authorization headers,
 * full prompts/responses, raw private reasoning, environment dumps, or
 * secret-bearing command lines into the fields).
 */
import {
  NodeSDK,
  api,
  metrics as otelMetrics,
  tracing,
  resources
} from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import {
  SEMRESATTRS_SERVICE_NAME,
  SEMRESATTRS_SERVICE_VERSION
} from "@opentelemetry/semantic-conventions";
import type {
  ObservabilityOptions,
  ObservabilityPort,
  StructuredLogger
} from "@cases/observability";

/** OTel's all-zero trace id marks an invalid / non-recording context. */
const INVALID_TRACE_ID = "00000000000000000000000000000000";

export interface OtelObservabilityDeps {
  readonly options: ObservabilityOptions;
  /**
   * Span batch export delay in ms. Production ~1000; tests pass a few ms so
   * a live test does not wait out the 5s SDK default.
   */
  readonly spanExportDelayMs?: number;
  /** Metric export interval in ms. Production ~15000; tests pass a small value. */
  readonly metricExportIntervalMs?: number;
  /** `component` stamped on log records (spec default: "s3-control"). */
  readonly component?: string;
  /**
   * Where log lines go (already-serialized JSON, no trailing newline).
   * Default: `process.stdout`. Tests inject a capturing sink.
   */
  readonly write?: (line: string) => void;
}

export class OtelObservability implements ObservabilityPort {
  private sdk: NodeSDK | undefined;
  private readonly root: StructuredLogger;

  constructor(private readonly deps: OtelObservabilityDeps) {
    this.root = makeLogger(deps, {});
  }

  async start(): Promise<void> {
    const { options } = this.deps;
    // Disabled: behave as a no-op (log only, no exporters) — the composition
    // root uses the same adapter in both modes.
    if (!options.otelEnabled || options.otlpEndpoint === "") {
      return;
    }

    const base = options.otlpEndpoint.replace(/\/+$/, "");
    const resource = resources.defaultResource().merge(
      resources.resourceFromAttributes({
        [SEMRESATTRS_SERVICE_NAME]: options.serviceName,
        [SEMRESATTRS_SERVICE_VERSION]: options.serviceVersion
      })
    );

    const traceExporter = new OTLPTraceExporter({ url: `${base}/v1/traces` });
    const spanProcessors = [
      new tracing.BatchSpanProcessor(traceExporter, {
        scheduledDelayMillis: this.deps.spanExportDelayMs ?? 1_000
      })
    ];

    const metricReaders = options.metricsEnabled
      ? [
          new otelMetrics.PeriodicExportingMetricReader({
            exporter: new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
            exportIntervalMillis: this.deps.metricExportIntervalMs ?? 15_000
          })
        ]
      : undefined;

    this.sdk = new NodeSDK({
      autoDetectResources: false,
      resource,
      spanProcessors,
      ...(metricReaders ? { metricReaders } : {})
    });
    // Synchronous: registers the global tracer/meter providers. Does not
    // await the collector (export I/O is on background timers).
    this.sdk.start();
  }

  async shutdown(): Promise<void> {
    const sdk = this.sdk;
    this.sdk = undefined;
    if (!sdk) {
      return;
    }
    try {
      await sdk.shutdown(); // flush + stop exporters/reader
    } catch (error) {
      // Swallow: a collector that is down must not fail the process or the
      // run drain. Logged (and not re-thrown) by design.
      this.root.warn("otel telemetry flush failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }

  logger(): StructuredLogger {
    return this.root;
  }
}

// --- structured logger -------------------------------------------------------

type Bindings = Record<string, unknown>;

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

function makeLogger(deps: OtelObservabilityDeps, bindings: Bindings): StructuredLogger {
  const write = deps.write ?? ((line: string) => process.stdout.write(line + "\n"));
  const threshold = levelRank(deps.options.logLevel);

  function emit(level: string, msg: string, fields?: Bindings): void {
    if (levelRank(level) < threshold) return;
    write(JSON.stringify(assembleRecord(deps, bindings, level, msg, fields)));
  }

  return {
    fatal: (m, f) => emit("fatal", m, f),
    error: (m, f) => emit("error", m, f),
    warn: (m, f) => emit("warn", m, f),
    info: (m, f) => emit("info", m, f),
    debug: (m, f) => emit("debug", m, f),
    trace: (m, f) => emit("trace", m, f),
    child: (b: Bindings) => makeLogger(deps, { ...bindings, ...b })
  };
}

/** Build a spec-ordered log record; never let a caller spoof span ids. */
function assembleRecord(
  deps: OtelObservabilityDeps,
  bindings: Bindings,
  level: string,
  msg: string,
  fields?: Bindings
): Record<string, unknown> {
  const { options } = deps;
  const merged: Bindings = { ...bindings, ...(fields ?? {}) };
  const reserved = new Set(["runId", "correlationId", "component", "traceId", "spanId"]);
  const rec: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    level,
    service: options.serviceName,
    version: options.serviceVersion,
    message: msg
  };
  if (merged["runId"] !== undefined) rec["runId"] = merged["runId"];
  if (merged["correlationId"] !== undefined) rec["correlationId"] = merged["correlationId"];

  const span = api.trace.getActiveSpan();
  if (span) {
    const ctx = span.spanContext();
    if (ctx.traceId && ctx.traceId !== INVALID_TRACE_ID) {
      rec["traceId"] = ctx.traceId;
      rec["spanId"] = ctx.spanId;
    }
  }

  rec["component"] =
    (merged["component"] as string | undefined) ?? deps.component ?? "s3-control";

  for (const [k, v] of Object.entries(merged)) {
    if (reserved.has(k)) {
      continue; // handled above / reserved
    }
    if (v !== undefined) rec[k] = v;
  }
  return rec;
}
