# ADR-0025: Audit-lane telemetry instrumentation (G4c3e)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §Observability requires the audit-lane `cases.audit.inspect` span and the
`cases_audit_findings_total` metric; live proofs over mocks).
**Related:** ADR-0021 (inference), ADR-0022 (journal), ADR-0023 (HTTP),
ADR-0024 (SSE), ADR-0014 (audit finding → algedonic mapping), ADR-0018 (OTel
adapter), ADR-0019 (telemetry port)

## Context

The observability spec's audit lane requires two signals per audited run:

- a `cases.audit.inspect` span covering one inspection, carrying the spec's
  `cases.audit.outcome` attribute;
- `cases_audit_findings_total` — a counter of the audit findings raised,
  broken down on the finding's code and severity.

The single inspection call-site is `RunAuditor.inspectRun`, but that service
is a **pure application-layer** component (the `core-no-framework` depcruise
rule forbids it from importing `@cases/observability` or any `@opentelemetry/*`
package). So, as with the journal lane (ADR-0022), the span + metric cannot be
applied at the call-site itself — they must be applied one layer up, at the
composition root, where the canonical `Telemetry` port is in scope.

The composition root injects `RunAuditor` into `AuditCompletionService`
(`composition.ts`). Wrapping the auditor **at that seam** means every audit
pass — the orchestrator's terminal-audit hook included — gets the span in one
place, with no per-call-site instrumentation.

## Decision

1. **Composition-layer decorator.** Add `bootstrap/audit-telemetry.ts`
   exposing `createTelemetryAuditor(inner, telemetry)`. It returns a
   `Pick<RunAuditor, "inspectRun">` that:
   - opens a `cases.audit.inspect` span around the inner `inspectRun`;
   - on success, records `cases.run.id`, the spec's `cases.audit.outcome`
     (the auditor's `passed | degraded | failed`), and `cases.audit.findings`
     (the finding count);
   - fires the `cases_audit_findings_total` counter **once per finding**,
     broken down on `cases.audit.finding_code` + `cases.audit.finding_severity`
     (both low-cardinality, allow-listed) plus `cases.run.id` — run-scoping a
     metric matches the journal lane's convention (ADR-0022);
   - on throw, records the error on the span and rethrows (the span is ended
     in `finally`, so it is closed exactly once on every path).

2. **Instruments are created at construction.** `cases_audit_findings_total`
   is a monotonic counter built in the decorator's constructor, so the
   composition root MUST build the decorator **after** `observability.start()`
   (the ADR-0021 post-`start()` ordering — instruments must not be created
   before the SDK is live).

3. **Inert when telemetry is absent.** `createTelemetryAuditor(inner,
   undefined)` returns the inner auditor **unchanged** — no NOOP surface to
   maintain, so shell / unit paths run the byte-for-byte same audit code the
   operational tests already exercise.

4. **Wiring (`composition.ts`).** The composition root wraps the auditor it
   already constructs:
   ```ts
   auditor: createTelemetryAuditor(
     new RunAuditor({ journal, clock }),
     telemetry,
   ),
   ```
   The `AuditCompletionService` (and therefore the orchestrator's terminal
   hook) is otherwise untouched — the decorator is a transparent seam.

## Alternatives considered

- **Instrument `RunAuditor.inspectRun` directly.** Rejected — `RunAuditor` is
  application-layer and the `core-no-framework` rule forbids it from importing
  the observability port. The decorator at the composition seam is the
  minimum-permissible layer.
- **A NOOP telemetry surface in the decorator (as G4c3d's SSE helper uses).**
  Rejected here — the decorator returns the inner auditor unchanged when no
  telemetry is wired, which is simpler and keeps the operational audit path
  byte-for-byte identical to what the existing tests exercise.
- **One `cases.audit.inspect` span per finding instead of per inspection.**
  Rejected — the spec's span is per-inspection; per-finding cardinality is
  carried by the counter, not by spans.

## Consequences

- One `cases.audit.inspect` span per audit pass, closed exactly once (via
  `finally`) on success and on throw — no leaks.
- `cases_audit_findings_total` is a real, run-scoped measurement of raised
  findings, broken down on code + severity.
- `createTelemetryAuditor(inner, undefined)` keeps shell / unit tests
  telemetry-free at zero cost.
- The audit's observable behavior (report, findings, algedonic raises) is
  unchanged — the decorator only adds telemetry around it.
- Live proof: `tests/integration/audit-telemetry.test.ts` stands up a real
  `OtelObservability` + `NodeSDK` + OTLP collector + `buildApp`, and wires the
  audit stack **exactly as `composition.ts` does** (real `RunAuditor` +
  `createTelemetryAuditor` + `AuditCompletionService` + real
  `JournalAlgedonicRaiser` + real `ReadinessRegistry`), then drives real runs
  over the loopback socket. A clean run audits to
  `cases.audit.outcome = passed` with `findings = 0` and fires no counter data
  point; a run whose admitted output budget is below the tokens the LLM
  actually emits raises a REAL `usage-over-budget` (error) finding → the span
  records `outcome = degraded` / `findings = 1` AND the
  `cases_audit_findings_total` counter fires once, broken down on
  `finding_code` + `finding_severity` + run id; exactly one `cases.audit.inspect`
  span per audited run (no leaks). 4 integration cases; full gate green
  (203 tests / 31 files).
