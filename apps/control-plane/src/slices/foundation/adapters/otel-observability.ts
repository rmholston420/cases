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
import { NodeSDK, api, metrics as otelMetrics, tracing, resources } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { PrometheusExporter } from "@opentelemetry/exporter-prometheus";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  SEMRESATTRS_SERVICE_NAME,
  SEMRESATTRS_SERVICE_VERSION
} from "@opentelemetry/semantic-conventions";
import { SpanStatusCode } from "@opentelemetry/api";
import type {
  HttpServerResponse,
  ObservabilityOptions,
  ObservabilityPort,
  StructuredLogger,
  Telemetry,
  TelemetryAttributeValue,
  TelemetryCounter,
  TelemetryGauge,
  TelemetryHistogram,
  TelemetryMeter,
  TelemetrySpan,
  TelemetryTracer,
  TelemetryUpDownCounter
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
  /**
   * The Prometheus exposition reader (ADR-0026). Created alongside the OTLP
   * metric reader when metrics are enabled, so the SDK's MeterProvider has TWO
   * readers: the periodic OTLP push (existing behavior) and the on-demand
   * Prometheus pull served by `GET /metrics`. `preventServerStart: true`
   * suppresses the exporter's own `:9464` server — we serve it on the
   * control-plane port instead. `undefined` when the SDK is off or metrics
   * are disabled → `metricsHandler()` returns `undefined` → empty 200.
   */
  private prometheus: PrometheusExporter | undefined;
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
          }),
          // Second reader: on-demand Prometheus exposition for `GET /metrics`
          // (ADR-0026). `preventServerStart: true` keeps it from opening its
          // own :9464 listener — we serve it on the control-plane port.
          (this.prometheus = new PrometheusExporter({ preventServerStart: true }))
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
    this.prometheus = undefined;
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
    // NodeSDK.shutdown() disposes its providers but leaves the GLOBAL registry
    // populated with the now-disposed provider. Clear it so a later start()
    // re-registers cleanly — a stale disposed provider would silently drop
    // every span and metric (verified: 2nd SDK start in one process exported
    // nothing until the global was disabled). The global API returns to
    // no-op proxies, so the disabled path stays throw-free.
    api.trace.disable();
    api.metrics.disable();
  }

  logger(): StructuredLogger {
    return this.root;
  }

  /**
   * The span + metric surface (spec §Observability). Backed by the OTel
   * GLOBAL providers that `start()` registered — so these calls are inert
   * no-ops when the SDK is off (the globals return no-op proxies) and are
   * auto-instrumented when it is on. Callers (and, transitively, the app)
   * never import `@opentelemetry/*` themselves.
   */
  telemetry(): Telemetry {
    return new OtelTelemetry();
  }

  /**
   * The live Prometheus exposition handler (ADR-0026) — or `undefined` when
   * the SDK / metrics are off, in which case the route answers an empty 200.
   *
   * The OTel handler is synchronous and ignores the request (it only reads the
   * meter provider's current state and writes `200 text/plain` + the body to
   * the response). We hand the route a node-typed function bound to the
   * exporter; the node-type cast lives here (the adapter), keeping the port
   * node-free. A real Fastify `reply.raw` (`ServerResponse`) satisfies the
   * port's structural `HttpServerResponse`.
   */
  metricsHandler(): ((request: unknown, response: HttpServerResponse) => void) | undefined {
    const exporter = this.prometheus;
    if (!exporter) {
      return undefined;
    }
    return (request, response) => {
      exporter.getMetricsRequestHandler(request as IncomingMessage, response as ServerResponse);
    };
  }
}

// --- spans + metrics (OTel global-provider backed) --------------------------

/**
 * The port's `Telemetry` implemented against the OTel global API.
 *
 * Why the global API (not a provider held here): `start()` registers the SDK's
 * tracer/meter providers on the global singletons; reading through them keeps
 * this a thin adapter and, critically, makes the disabled path free — with no
 * SDK started, `api.trace.getTracer()`/`api.metrics.getMeter()` return no-op
 * proxies, so every call below is a no-op that never throws.
 */
class OtelTelemetry implements Telemetry {
  private readonly _tracer: TelemetryTracer;
  private readonly _meter: TelemetryMeter;

  constructor() {
    this._tracer = new OtelTracer();
    this._meter = new OtelMeter();
  }

  get tracer(): TelemetryTracer {
    return this._tracer;
  }

  get meter(): TelemetryMeter {
    return this._meter;
  }
}

/**
 * `runInSpan` via `api.context.with`: the span is active for the whole callback
 * (sync or async) and is ended exactly once in a `finally`. Verified against
 * the SDK: `context.with` awaits an async callback and propagates its
 * rejection, so an async span spans its full awaited duration and a throwing
 * callback re-throws after the span is ended.
 */
class OtelTracer implements TelemetryTracer {
  runInSpan(
    name: string,
    attributes: Record<string, TelemetryAttributeValue>,
    fn: (span: TelemetrySpan) => unknown
  ): unknown {
    const tracer = api.trace.getTracer("cases-control-plane");
    // A no-op tracer (SDK off) returns a no-op span; setAttribute is safe on it.
    const span = tracer.startSpan(name);
    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined) span.setAttribute(k, v);
    }
    const portSpan: TelemetrySpan = {
      setAttribute: (k, v) => {
        span.setAttribute(k, v);
      },
      recordError: (error) => {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error)
        });
        span.recordException(toOtelException(error));
      },
      end: () => {
        span.end();
      }
    };
    // context.with awaits `fn` (async or sync) and exits the span context only
    // after it settles; the `finally` ends the span regardless of outcome.
    return api.context.with(api.trace.setSpan(api.context.active(), span), async () => {
      try {
        return await fn(portSpan);
      } finally {
        span.end();
      }
    });
  }

  /**
   * Open a span and hand it back OPEN (not ended, not context-activated) so the
   * caller can hold it across two call sites (e.g. an HTTP request that opens in
   * `onRequest` and closes in `onResponse`). The caller is responsible for
   * `span.end()`. Same no-op-safety as `runInSpan`: an SDK-off tracer returns a
   * no-op span whose `end()` is a throw-free no-op.
   */
  startSpan(name: string, attributes: Record<string, TelemetryAttributeValue>): TelemetrySpan {
    const tracer = api.trace.getTracer("cases-control-plane");
    const span = tracer.startSpan(name);
    for (const [k, v] of Object.entries(attributes)) {
      if (v !== undefined) span.setAttribute(k, v);
    }
    return {
      setAttribute: (k, v) => {
        span.setAttribute(k, v);
      },
      recordError: (error) => {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: error instanceof Error ? error.message : String(error)
        });
        span.recordException(toOtelException(error));
      },
      end: () => {
        span.end();
      }
    };
  }
}

class OtelMeter implements TelemetryMeter {
  private readonly scope = api.metrics.getMeter("cases-control-plane");

  counter(name: string, opts?: { description?: string; unit?: string }): TelemetryCounter {
    const c = this.scope.createCounter(name, metricOpts(opts));
    return { add: (v, attrs) => c.add(v, attrs as SpanAttributes) };
  }

  histogram(name: string, opts?: { description?: string; unit?: string }): TelemetryHistogram {
    const h = this.scope.createHistogram(name, metricOpts(opts));
    return { record: (v, attrs) => h.record(v, attrs as SpanAttributes) };
  }

  upDownCounter(
    name: string,
    opts?: { description?: string; unit?: string }
  ): TelemetryUpDownCounter {
    const u = this.scope.createUpDownCounter(name, metricOpts(opts));
    return { add: (v, attrs) => u.add(v, attrs as SpanAttributes) };
  }

  gauge(name: string, opts?: { description?: string; unit?: string }): TelemetryGauge {
    const g = this.scope.createGauge(name, metricOpts(opts));
    return { record: (v, attrs) => g.record(v, attrs as SpanAttributes) };
  }
}

/** Forward only the api-MetricOptions fields (description/unit). */
function metricOpts(opts?: {
  description?: string;
  unit?: string;
}): { description?: string; unit?: string } | undefined {
  if (!opts) return undefined;
  const out: { description?: string; unit?: string } = {};
  if (opts.description !== undefined) out.description = opts.description;
  if (opts.unit !== undefined) out.unit = opts.unit;
  return Object.keys(out).length === 0 ? undefined : out;
}

/** Map a port attribute record to the api `Attributes` shape. */
type SpanAttributes = Record<string, string | number | boolean>;

/** api `recordException` takes `string | {code|message|name, stack?}`. */
function toOtelException(error: unknown): string | { message: string; stack?: string } {
  if (error instanceof Error) {
    const out: { message: string; stack?: string } = { message: error.message };
    if (error.stack !== undefined) out.stack = error.stack;
    return out;
  }
  return String(error);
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

  rec["component"] = (merged["component"] as string | undefined) ?? deps.component ?? "s3-control";

  for (const [k, v] of Object.entries(merged)) {
    if (reserved.has(k)) {
      continue; // handled above / reserved
    }
    if (v !== undefined) rec[k] = v;
  }
  return rec;
}
