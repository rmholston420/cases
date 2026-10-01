# ADR-0018: Concrete OpenTelemetry adapter behind the observability port

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
the spec mandates OpenTelemetry; the port's doc comment promises the concrete SDK
wiring)

## Context

DoD audit gap **G4** flagged that the spec's telemetry obligation was only
*partially* built: `packages/observability` defines the `ObservabilityPort`
interface and a `NoopObservability`, and its doc comment explicitly promises
that "the concrete OTel SDK wiring (OTLP exporters, resources, semconv) lives in
the control plane's platform/telemetry adapter." But that adapter did not
exist, and the port was **never referenced anywhere** in the control-plane — the
config's `observability` section was read by no code, and the app's lifecycle
logs went straight to `console`/Hono pino.

The spec (§Observability, §Shutdown, §Structured logs) is explicit about the
contract:

- OpenTelemetry must initialize **before** instrumented application modules
  import (i.e. before the HTTP listener opens).
- Traces and metrics export over OTLP-HTTP to a configured collector.
- Every log record is one JSON line with the fixed shape
  `{ timestamp, level, service, version, message, runId?, correlationId?,
  traceId?, spanId?, component }`.
- Graceful shutdown closes HTTP, journal, **and telemetry** — a telemetry flush
  must not fail the process or the run drain.
- The application depends on the *port*, never on `@opentelemetry/*` directly.

This ADR records the decision for **G4a** (the adapter) and **G4b** (wiring the
port into the composition root + start). G4c — instrumenting the spec's 11 named
spans and ~19 `cases_*` metrics across the run lifecycle — is a follow-up.

## Decision

1. **Location — `src/slices/foundation/adapters/otel-observability.ts`.** The
   adapter implements `ObservabilityPort`. It lives in an `adapters/` directory
   so the hexagonal depcruise rule `only-bootstrap-wires-adapters` holds: only
   `bootstrap/composition.ts` instantiates it, and no application module imports
   a `@opentelemetry/*` package. Depcruise is a hard gate (0 violations, 62
   modules).

2. **SDK wiring — `NodeSDK` with an explicit service resource.** `start()`
   builds a `Resource` from `defaultResource()` merged with
   `service.name = "cases-control-plane"` and `service.version` (read from the
   control-plane `package.json`), an `OTLPTraceExporter` to `${endpoint}/v1/traces`
   (wrapped in a `BatchSpanProcessor`), and — when `metricsEnabled` — a
   `PeriodicExportingMetricReader` over an `OTLPMetricExporter` to
   `${endpoint}/v1/metrics`. `autoDetectResources: false` so the resource is
   exactly what we declare. `start()` calls `sdk.start()` synchronously (it only
   registers the global tracer/meter providers; export I/O is on background
   timers), so it **never blocks boot on a possibly-absent collector**.

3. **Robustness — a down collector must not kill the plane.** Two rules:
   - `start()` resolves without awaiting the collector.
   - `shutdown()` **swallows** any flush error. The SDK's flush rejects if the
     OTLP endpoint is unreachable; that is logged (warn) and never re-thrown, so
     a missing collector cannot fail the process or abort the in-flight run
     drain. This is what makes `shutdown()` safe to fold into the process
     shutdown path.

4. **Structured logs through the port — spec shape, span-aware.** The adapter
   provides the `StructuredLogger`. Each record is a single JSON line in the
   spec's exact field order. `traceId`/`spanId` are auto-enriched from the active
   OTel span when one is in scope (and never spoofed by a caller). The §S3*
   logging rules (never log API tokens, auth headers, full prompts/responses,
   raw private reasoning, env dumps, or secret-bearing command lines) are the
   *caller's* responsibility, enforced at the call site.

5. **Disabled mode is a no-op exporter, still a real logger.** When
   `otelEnabled=false` or `otlpEndpoint` is empty, `start()` skips the exporters
   entirely but the structured logger still works — so the app always logs in the
   spec shape regardless of telemetry config. The composition root uses the *same*
   adapter in both modes (no branching on a `NoopObservability`), which is why
   `NoopObservability` remains only a test fixture.

6. **Composition-root wiring (G4b).** `buildCompositionRoot()` constructs
   `OtelObservability` and `await`s `start()` **before** the run infrastructure is
   built — satisfying "initialize before instrumented modules" (start.ts awaits
   the root before opening the listener). `ObservabilityPort` is exposed on the
   root, and its `shutdown()` is folded into the root's `close()`, so graceful
   shutdown now closes HTTP → journal → telemetry.

7. **Lifecycle logs migrated to the port.** `start.ts`'s orphan-recovery,
   projection-rebuild, "listening", and shutdown logs now go through
   `root.observability.logger()`. Hono's per-request access log (`logger: true`)
   is a *separate* concern (request-level, not application lifecycle) and is left
   in place.

## Consequences

**Positive**

- The port's promised concrete adapter now exists and is consumed; the DoD G4
  "concrete SDK wiring does not exist" gap is closed for G4a+G4b.
- Structured logs match the spec shape exactly (verified live: `service`,
  `version`, `component` all populated) and carry `traceId`/`spanId` when a span
  is active — the hook G4c instrumentation will lean on.
- Telemetry is fully opt-in and safe: no collector present → the plane boots,
  serves, and shuts down cleanly (flush failure swallowed).
- Application code depends only on the port; `@opentelemetry/*` stays an adapter
  detail (depcruise-verified).

**Negative / follow-ups**

- **G4c is still open.** The 11 named spans (`cases.run.execute`,
  `cases.journal.append`, `cases.inference.stream`, …) and the ~19 `cases_*`
  metrics are not yet instrumented; the adapter exports no signals until code
  creates them. That is the next sub-task.
- `/metrics` (Prometheus pull endpoint) is not yet exposed; the spec lists it in
  the health-endpoint table. The OTLP-HTTP metric *push* path is wired; a
  Prometheus scrape endpoint is a separate decision (needs
  `@opentelemetry/exporter-prometheus`, which is not currently a direct dep of
  the control plane).
- `service.version` is read from `package.json` at boot; if that file is ever
  absent the adapter falls back to a literal (the plane is single-package).

## Alternatives considered

- **Let each module import `@opentelemetry/api` directly.** Rejected — breaks the
  hexagonal "frameworks are adapters" boundary and the depcruise gate; the port
  exists precisely so app code stays OTel-agnostic.
- **Ship a separate `platform/telemetry` package.** Rejected — the port's doc
  comment says "the control plane's platform/telemetry adapter," and there is no
  second deployment target; an in-app adapter directory satisfies the promise with
  less surface.
- **Make `shutdown()` re-throw flush failures.** Rejected — the spec requires the
  process to exit cleanly even when the collector is down; a telemetry failure is
  not a correctness failure of the run.

## Evidence

- **Live (real process, real journal):** control plane restarted with this code —
  boot log shows spec-shaped records:
  `{"timestamp":"…","level":"info","service":"cases-control-plane","version":"0.1.0",
  "message":"CASES projection rebuild: restored run read models from the durable
  journal","component":"s3-control","count":3}` and the "listening" record.
  `/healthz` → 200, `/api/v1/runs` → 200 (3 restored runs).
- **Adapter integration test** (`tests/integration/otel-observability.test.ts`):
  stands up a real local OTLP HTTP sink, runs the real `NodeSDK`, and asserts the
  wire payload — decodes the `/v1/traces` body and checks the exported span name +
  attributes; plus the disabled-mode and shutdown-swallow rules. 4 tests.
- **Gate:** full suite green (180 tests / 25 files), eslint 0, depcruise 0
  violations (62 modules), `tsc` clean (control-plane, scripts, root).
