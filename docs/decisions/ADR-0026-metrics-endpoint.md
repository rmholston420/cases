# ADR-0026: `GET /metrics` Prometheus exposition endpoint (G4c3f)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §API mandates a `GET /metrics` pull endpoint; live proofs over mocks;
minimal-change — no change to the `start()` gating, so the spec's default
config, `OTEL_ENABLED=false`, yields a present-but-empty `/metrics`).
**Related:** ADR-0018 (OTel adapter), ADR-0019 (telemetry port), ADR-0021
(post-`start()` instrument ordering), ADR-0023 (HTTP-lane telemetry), ADR-0024
(SSE-lane telemetry — the `reply.hijack()` + raw-response pattern reused here)

## Context

The observability spec's API surface (line 855) requires a `GET /metrics`
endpoint that serves a live Prometheus exposition, and the env config
defines `CASES_METRICS_PATH=/metrics`. OTLP-HTTP metric _push_ is already
wired (ADR-0018: `OTLPMetricExporter` under a `PeriodicExportingMetricReader`),
but the _pull_ endpoint — the thing a Prometheus scraper or `curl /metrics`
exercises — was absent.

The canonical OpenTelemetry mechanism for this is
`@opentelemetry/exporter-prometheus`, whose `PrometheusExporter` is a
`MetricReader`: it must be registered with the SDK's meter provider to receive
the same instruments the OTLP reader does, and it exposes a
`getMetricsRequestHandler(_request, response): void` that serializes the
collected meters to `text/plain` and writes them to a raw
`http.ServerResponse`.

Two facts from the 0.222.0 source shape the design:

- `getMetricsRequestHandler` **ignores the request** (its first parameter is
  `_request`) and writes only to the response — so the endpoint can hand it the
  raw request/response pair and let OTel write the body.
- The exporter's own `:9464` server (and its `_notFound` URL gate) lives in
  `_requestHandler`, which we never call; with `preventServerStart: true` no
  side server is opened, and calling `getMetricsRequestHandler` directly is the
  supported path to embed the exposition in an existing HTTP server (ours).

## Decision

1. **A second metric reader, not a fork.** In `OtelObservability.start()`, when
   `metricsEnabled`, the reader array gains a
   `new PrometheusExporter({ preventServerStart: true })` **alongside** the
   existing `PeriodicExportingMetricReader`. Both readers observe the same
   instruments from the same meter provider, so OTLP push and Prometheus pull
   report identical values. The exporter instance is retained on the adapter
   (`this.prometheus`) and cleared in `shutdown()`.

2. **Port seam stays node-free.** `@cases/observability` is a pure,
   node-type-free package (it only depends on `@opentelemetry/api`). A
   `node:http`-typed handler cannot be named on `ObservabilityPort` without
   pulling a Node dependency into the framework layer. Instead the port declares
   a structural, node-free type:

   ```ts
   /** The raw HTTP response the handler writes the exposition to. */
   export interface HttpServerResponse {
     statusCode: number;
     setHeader(name: string, value: string): void;
     end(chunk?: string): void;
   }
   // on ObservabilityPort:
   /** `undefined` when telemetry is disabled (the route answers empty). */
   metricsHandler():
     | ((request: unknown, response: HttpServerResponse) => void)
     | undefined;
   ```

   The `request` parameter is `unknown` (OTel ignores it, so the route passes
   `request.raw` through honestly without a `node:http` cast in the port).
   `NoopObservability.metricsHandler()` returns `undefined`. The single
   `node:http` cast lives in the adapter (`otel-observability.ts`), which has
   node types — the OTel node-typed handler is narrowed to the port's
   structural type in one place.

3. **Wiring: `start.ts` → `buildApp` → route.** `start.ts` reads
   `root.observability.metricsHandler()` (narrowed to a local) and, only when
   defined, spreads `metricsHandler` into `buildApp` (the
   `exactOptionalPropertyTypes`-safe conditional spread). `buildApp` registers
   `GET /metrics`: when a handler is present it `reply.hijack()`s (the ADR-0024
   SSE pattern) and hands `request.raw` + `reply.raw` to the handler, which
   writes `200` + `content-type: text/plain` + the exposition body to the raw
   response; when absent it answers `200` with an empty body.

4. **OpenAPI + contract.** The doc gains a `metrics` tag and a `/metrics` path
   (GET, `operationId` `getMetrics`, `security: []`, 200 `text/plain`); the
   contract test's exact path-set assertion gains `/metrics` (it sorts between
   `/healthz` and `/openapi.json`).

## Alternatives considered

- **Run the exporter's own `:9464` server.** Rejected — the spec wants
  `/metrics` on the control-plane port, and a second listening port on
  `127.0.0.1` is exactly the kind of surface the `preventServerStart` flag
  exists to avoid.
- **Add the handler type to the framework `ObservabilityPort` via `node:http`.**
  Rejected — it would introduce a Node type dependency into a pure port package
  (`packages/observability` has no `@types/node`). The structural
  `HttpServerResponse` keeps the port framework- and node-agnostic; the cast
  stays in the adapter.
- **Serialize manually (read instruments, format text/plain).** Rejected — it
  re-implements the exporter's formatting/labeling and diverges from the
  canonical exposition; the exporter already does it correctly.
- **Change `start()` gating so `/metrics` always reflects metrics state.**
  Rejected (Lama, minimal-change) — the endpoint simply mirrors whether the SDK
  is live; under the spec's default `OTEL_ENABLED=false` the SDK is off, so
  `/metrics` is present-but-empty, which is the correct, honest answer.

## Consequences

- `GET /metrics` serves a live Prometheus exposition **only when OTel is on**
  (OTLP endpoint configured + enabled); otherwise it is a present, empty `200`.
- OTLP push and Prometheus pull report the same instruments (shared meter
  provider, two readers) — no fork in the numbers.
- No new listening port (`preventServerStart: true`).
- The `node:http` cast is confined to the adapter; the port stays
  node-agnostic (no `@types/node` needed in `packages/observability`).
- Shell/unit tests that omit `telemetry` are unaffected: the route answers empty
  with no exporter constructed.
- Live proof: `tests/integration/metrics-endpoint.test.ts` stands up a real
  `OtelObservability` + `NodeSDK` (dual reader) + OTLP collector + `buildApp`
  with the run routes wired **exactly as `composition.ts` does** (real
  `RunOrchestrator` carrying `telemetry: adapter.telemetry()`, real LLM adapter
  over the loopback socket). It asserts `GET /metrics` returns `200`
  `content-type: text/plain` and that after a `POST /runs` the real
  `cases_runs_requested_total` counter (labelled on `cases.run.status` +
  `cases.run.result`) appears in the scraped body with value `1.0` — and that
  the OTLP push lane still carries the same counter (both readers live). The
  off path is proven with `buildApp` alone: `/metrics` is present, `200`, empty
  body. 3 cases (1 off + 2 on); full gate green (206 tests / 32 files).
