# ADR-0019: OTel-agnostic telemetry port (spans + metrics) for G4c1

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
the spec's §Observability obligates the 11 named spans + ~19 `cases_*` metrics;
this ADR builds the foundation those call-sites will sit on)

## Context

ADR-0018 (G4a+G4b) delivered the concrete `NodeSDK` adapter and the
spec-shaped structured logger behind the `ObservabilityPort`. But the
`ObservabilityPort` only exposed `start()` / `shutdown()` / `logger()`. The
spec's actual telemetry obligation — **spans and metrics** — had no port
surface at all: the adapter could not create a span or a counter without
application code importing `@opentelemetry/*` directly, which the depcruise
`core-no-framework` rule forbids (any slice's `domain|application|ports` may
not import `@cases/observability` or any FRAMEWORK package — `import type`
included).

G4c is staged: **G4c1** = the telemetry _foundation_ (the port's span + metric
surface + adapter implementation + live wire test, with **no** orchestrator
changes yet). G4c2 (orchestrator call-sites) and G4c3 (inference / journal /
HTTP / SSE / audit) consume this foundation. This ADR records G4c1.

Two non-obvious facts shaped the design (both verified empirically before
writing code):

1. **`startActiveSpan` with an async callback ends the span when the promise is
   _created_, not when it resolves** — so an async span reports ~0 ms duration
   and does not parent anything across `await`. The port's span API had to use
   `context.with` + explicit `span.end()`.
2. **`NodeSDK.shutdown()` disposes its providers but leaves the _global_
   registry populated with the disposed provider.** A second `start()` in the
   same process therefore kept a dead provider and silently dropped every span
   and metric (probe: first SDK start exported 722 bytes to the collector,
   second start exported nothing).

## Decision

1. **OTel-agnostic port types in `packages/observability/src/telemetry.ts`.**
   New types: `Telemetry`, `TelemetryTracer`, `TelemetrySpan`,
   `TelemetryMeter`, `TelemetryCounter`, `TelemetryHistogram`,
   `TelemetryUpDownCounter`, `TelemetryGauge`, `TelemetryAttributeValue`.
   `TelemetryTracer.runInSpan(name, attributes, fn)` and the four meter
   instruments (`counter` / `histogram` / `upDownCounter` / `gauge`). No
   `@opentelemetry/*` import anywhere in the port — the types are plain
   TypeScript, so any slice can reference them (via a slice-local structural
   port in G4c2) without touching a FRAMEWORK package.

2. **`ObservabilityPort` gains `telemetry(): Telemetry`.** `NoopObservability`
   implements it with a module-level inert `NOOP_TELEMETRY` (no-op span +
   instruments that never throw, and `runInSpan` runs the callback and
   propagates its result or rejection) — the disabled-mode contract.

3. **Adapter backed by the OTel _global_ API** (`api.trace.getTracer` /
   `api.metrics.getMeter`, the singletons `NodeSDK.start()` registers).
   Reading through the globals keeps the adapter thin and makes the disabled
   path free: with no SDK started, the globals return no-op proxies, so every
   call is a throw-free no-op. No per-instance provider to hold or hand off.

4. **`runInSpan` runs on `api.context.with` + explicit `span.end()` in a
   `finally`.** `context.with` activates the span for the whole callback
   (sync or async), awaits an async callback, and propagates its rejection —
   so the span spans its full awaited duration, parents children correctly,
   a throwing callback re-throws after the span is ended, and the span ends
   exactly once. (Not `startActiveSpan`, for the reason in Context #1.)

5. **`shutdown()` clears the globals.** After the SDK flush (still swallowed
   per ADR-0018), the adapter calls `api.trace.disable()` and
   `api.metrics.disable()`, so a later `start()` re-registers cleanly instead
   of inheriting a disposed global (Context #2). The disabled path stays
   throw-free.

## Consequences

**Positive**

- The port now has the span + metric surface the spec's telemetry obligation
  requires; G4c2/G4c3 call-sites can create signals without importing
  `@opentelemetry/*`.
- Async span semantics are correct (durations, parenting, error propagation) —
  verified live, not assumed.
- The disabled path and the restart path are both safe: no-throw when the SDK
  is off, and a re-start after shutdown exports again.
- Depcruise-verified: the port lives in `packages/observability` (no framework
  import); only the adapter and the composition root touch `@opentelemetry/*`.

**Negative / follow-ups**

- **G4c2/G4c3 still open.** The 11 named spans and ~19 `cases_*` metrics are
  not yet instrumented at call-sites; the foundation exists but nothing creates
  signals yet.
- **The run slice needs a slice-local structural telemetry port.** Because
  `core-no-framework` forbids it importing `@cases/observability` directly,
  G4c2 will define a slice-local port (the `inference.ts` pattern) whose shape
  `OtelTelemetry` satisfies structurally, injected at the composition root.

## Alternatives considered

- **Let call-sites import `@opentelemetry/api` directly.** Rejected — breaks
  the hexagonal boundary and the depcruise gate; the port exists precisely so
  app code stays OTel-agnostic.
- **`startActiveSpan` for `runInSpan`.** Rejected — an async callback ends the
  span when the promise is created (Context #1), corrupting durations and
  parenting.
- **Hold the provider per adapter instance instead of using globals.**
  Rejected — the globals make the disabled path free (no-op proxies) and avoid
  a provider lifecycle to hand off; the only cost (stale global after
  `shutdown`) is resolved by decision #5.

## Evidence

- **Live probe (real process, real OTLP sink):** two sequential SDK
  start/span/shutdown cycles in one process — first exported 722 bytes to
  `/v1/traces`, second exported **0** (`SECOND_CYCLE_LOST`) until
  `api.trace.disable()` was added to `shutdown()`.
- **Adapter integration test** (`tests/integration/otel-observability.test.ts`,
  3 new cases over a real local OTLP HTTP sink):
  - _parent + nested async spans through the port's `runInSpan`_ — decodes the
    `/v1/traces` JSON and asserts the child's `parentSpanId` equals the parent's
    `spanId`, both share one 32-hex `traceId`, and both sets of attributes are
    present (proves correct parenting + full async duration).
  - _counter + gauge + histogram through the port's meter_ — decodes the
    `/v1/metrics` JSON and asserts all three `cases_*` names made the wire with
    their attribute keys/values (a real measurement, not an echo).
  - _port telemetry inert when the SDK is disabled_ — `runInSpan` resolves,
    meter calls are no-ops (no throw), and a throwing body still rejects.
- **Gate:** full suite green (183 tests / 25 files, +3), eslint 0, depcruise 0
  violations (63 modules), `pnpm typecheck` clean (all packages + web +
  scripts).
