# ADR-0020: Run-orchestrator telemetry instrumentation (G4c2)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §Observability obligates the 11 named spans + ~19 `cases_*` metrics at
real call-sites)

## Context

ADR-0019 (G4c1) delivered the OTel-agnostic telemetry port surface
(`TelemetryTracer.runInSpan` + `TelemetryMeter`) and the adapter's
`telemetry()` method. But nothing _created_ signals yet — the spec's spans and
metrics were still absent at every call-site. G4c2 instruments the
run-orchestrator lane, the first consumer.

The orchestrator's four spec spans and run-lane metrics are:

- **Spans:** `cases.policy.evaluate` (S5 gate), `cases.coordination.acquire`
  (S2 lease), `cases.admission.evaluate` (S3 admission), `cases.run.execute`
  (the whole execution lane).
- **Metrics:** `cases_runs_requested_total`, `cases_runs_admitted_total`,
  `cases_runs_rejected_total`, `cases_runs_completed_total`,
  `cases_runs_failed_total`, `cases_runs_cancelled_total` (counters),
  `cases_runs_active`, `cases_runs_queued` (gauges), and
  `cases_run_duration_seconds` (histogram).

The hard constraint: the run slice's `application/` layer may not import
`@cases/observability` or any FRAMEWORK package (depcruise `core-no-framework`,
`import type` included) — the same rule that keeps it off `@opentelemetry/*`.

## Decision

1. **Slice-local structural telemetry port**
   (`slices/run/ports/telemetry.ts`). Mirrors `@cases/observability`'s
   `Telemetry*` shapes one-for-one, but is declared _inside the run slice_ so
   the orchestrator imports only its own port. The composition root passes
   `observability.telemetry()` (the adapter's concrete surface) into
   `RunDependencies.telemetry` — structural typing satisfies the port at the
   seam, exactly how `TerminalAuditPort` is satisfied by
   `AuditCompletionService`. This is the `inference.ts` local-port idiom.

2. **`telemetry` is optional with a `NOOP_TELEMETRY` fallback.** When unwired
   (every existing test), each span is a pass-through and each instrument is a
   no-op. All 6 pre-existing orchestrator tests keep running unchanged against
   the inert path — zero test blast radius.

3. **Gauges are derived from live state, not a maintained set.**
   `cases_runs_active` counts runs whose status is `admitted`|`running` at each
   mutation point; `cases_runs_queued` records `queue.length`. Deriving from
   the run map makes the value drift-free (an id can only be "active" while one
   of the lane's states holds it) and removes the whole class of
   set-keep-in-sync bugs. Recorded at admission, terminal, and promote so a
   scrape sees the current value.

4. **Duration comes from the `ClockPort`, never a raw clock read.**
   `cases_run_duration_seconds` is computed as
   `Date.parse(clock.now()) - Date.parse(startedAt)` in the `executeRun`
   `finally`. This respects the "time comes from the ClockPort" invariant and
   is deterministic under `FixedClock` (which supports `advance()`), so the
   histogram value is testable.

5. **`cases.run.execute` wraps the whole lane via an extracted
   `executeRunLane(run, startedAt, span)`** rather than re-indenting ~70 lines.
   The terminal status is a span attribute (set in `finally` after the lane
   resolves), the duration is recorded in `finally`, and the terminal counters
   are added at their exact branch (completed / cancelled / failed).

6. **A bug found and fixed during the work:** the `runsFailed` counter was
   created in the constructor but never incremented — `failRun` added no
   counter (only the completed and cancelled branches did). Fixed by adding
   `runsFailed.add(1, …)` in `failRun`.

## Consequences

**Positive**

- The orchestrator emits its four spec spans + run-lane metrics on the real
  OTLP wire — verified live (real `NodeSDK`, real `RunOrchestrator`, real
  collector), not assumed.
- The hexagonal boundary holds: the run slice imports only its own local port;
  depcruise confirms 0 violations (64 modules).
- Gauges are drift-free by construction; duration is deterministic in tests.
- Zero regression: existing orchestrator tests run against the NOOP path
  unchanged.

**Negative / follow-ups**

- **G4c3 still open:** the inference / journal / HTTP / SSE / audit spans +
  the `cases_inference_*` / `cases_journal_*` / `cases_sse_*` metrics are not
  yet instrumented. The local-port pattern here generalizes: each slice that
  can't import `@cases/observability` declares its own structural mirror,
  injected at the composition root.
- **`/metrics` (Prometheus pull) still open** — needs
  `@opentelemetry/exporter-prometheus`; OTLP-HTTP metric _push_ is already
  wired.

## Alternatives considered

- **Have the orchestrator import `@cases/observability`'s types directly.**
  Rejected — depcruise `core-no-framework` forbids it (the port exists
  precisely so app code stays framework-agnostic).
- **Maintain an explicit "active run ids" set for the gauge.** Rejected —
  a set requires add-on-admission / remove-on-terminal bookkeeping at every
  terminal path and is drift-prone if any path is missed; deriving the count
  from run status is simpler and self-correcting.
- **`Date.now()` for the duration.** Rejected — breaks the ClockPort
  invariant and makes the histogram non-deterministic in tests.

## Evidence

- **Live wire test** (`tests/integration/run-orchestrator-telemetry.test.ts`,
  3 cases over a real local OTLP HTTP sink):
  - _completed + failed runs through the real adapter + real orchestrator_ —
    decoded `/v1/traces` carries all four span names; a `cases.run.execute`
    span has `cases.run.id` / `cases.run.status=completed` /
    `cases.model.id` attributes and a 32-hex `traceId`; the
    `cases.policy.evaluate` span carries `cases.policy.version`. Decoded
    `/v1/metrics` carries all seven run-lane metric names with the run
    status + model as real attribute values (a measurement, not an echo).
  - _policy denial_ — the `cases.policy.evaluate` span still exports and
    `cases_runs_rejected_total` reaches the wire.
  - _no telemetry wired_ — the NOOP path runs a completed run end-to-end with
    no throw and no SDK started.
- **Gate:** full suite green (186 tests / 26 files, +3), eslint 0, depcruise
  0 violations (64 modules), `pnpm typecheck` clean (all packages + web +
  scripts).
