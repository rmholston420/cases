# ADR-0022: Journal-lane telemetry instrumentation (G4c3b)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §Observability requires the `cases.journal.append` span + the
`cases_journal_append_duration_seconds` / `cases_journal_append_failures_total`
metrics; live proofs over mocks).

## Context

`@cases/event-journal` is a **shared, dependency-free hexagonal port** (ADR-0004):
domain and application layers depend only on `EventJournalPort`; the durable
`SqliteEventJournal` and the `InMemoryJournal` are the two adapters. Four
consumers append in production — the run orchestrator, the audit-completion
service, the algedonic raiser, and orphan recovery — and a fifth (projection
rebuild) reads. Instrumenting each call-site would scatter the span + metrics
across five modules and risk drift (one consumer forgets, one uses the wrong
labels).

The spec (§Observability, the `cases.journal.append` row) asks for a **single**
journal-append span and two metrics. The natural home is the port boundary —
instrument the `EventJournalPort` itself so every append is covered in one
place.

Two constraints shape the design:

1. **No framework deps in the shared package.** `@cases/event-journal` is a
   dependency-free contract (no `@opentelemetry/*`, no `@cases/observability`).
   Adding the SDK there would break the hexagonal boundary (the port package
   would depend on a framework) and would force _every_ consumer of the package
   to carry OTel. So the instrumentation lives **outside** the package.
2. **Depcruise `core-no-framework`.** A slice's `domain | application | ports`
   may not import `@cases/observability` or any FRAMEWORK package. The adapters
   layer (`adapters/`) is _not_ in that `from` clause, so an adapter may take
   the canonical `Telemetry` type directly — no slice-local mirror is needed
   here (unlike the run orchestrator, which sits in the application layer).

## Decision

Add a **`TelemetryEventJournal` decorator** at
`apps/control-plane/src/slices/foundation/adapters/telemetry-event-journal.ts`.
It `implements EventJournalPort`, holds an `inner: EventJournalPort`, and wraps
`append` / `appendExpected` / `appendIdempotent` in the `cases.journal.append`
span while recording the two metrics. The pass-through methods (`read`,
`lastSequence`, `listRuns`, `hasIdempotencyKey`, `close`) delegate unchanged —
they are not spec-instrumented.

The composition root keeps the raw journal for the readiness probe (a read-only
`lastSequence` check that is not part of any run trace) and constructs the
decorator in its place for every append-producing consumer:

```ts
const rawJournal = new SqliteEventJournal({ file: journalFile });
// … after `await observability.start()` …
const journal = new TelemetryEventJournal(rawJournal, observability.telemetry());
```

That `journal` (the wrapper) is what flows into `ReadinessRegistry`'s siblings:
`JournalAlgedonicRaiser`, `AuditCompletionService`, `recoverOrphanedRuns`,
`RunOrchestrator`, `rebuildProjections`, and the `runRouteDeps` replay source.
The probe gets `rawJournal` explicitly.

### Span + metric contract (exact spec names)

| Signal          | Kind      | Name                                                    |
| --------------- | --------- | ------------------------------------------------------- |
| append span     | span      | `cases.journal.append`                                  |
| append duration | histogram | `cases_journal_append_duration_seconds` (`unit: "s"`)   |
| append failures | counter   | `cases_journal_append_failures_total` (`unit: "error"`) |

Span attributes (allow-listed scalars only — no envelope `data`, no payload):
`cases.run.id`, `cases.event.type` (the `EventTypeId`), and
`cases.event.sequence` — read from the **stored** event, because `sequence` is
journal-assigned and is not present on the `DomainEventInput` the caller
supplies.

### Failure semantics

A throwing append (e.g. `SequenceMismatchError` on a stale
`appendExpected`) calls `span.recordError(error)` (which sets the span status
to `ERROR` + `recordException` in the OTel adapter) and increments
`cases_journal_append_failures_total`, then **re-throws** so the caller's error
handling is untouched. The duration histogram is recorded in a `finally` so the
failing append's latency is still measured.

### Construction ordering (carries the ADR-0021 lesson forward)

`TelemetryEventJournal` creates its two instruments in its **constructor**
(`meter.histogram(...)` / `meter.counter(...)`), and `OtelMeter` captures the
global meter at instrument-creation time. The composition root therefore builds
the decorator **after** `await observability.start()` — the same invariant
that forced the inference adapter's reorder in ADR-0021. Build it before
`start()` and the instruments bind to the no-op meter proxy and never record.

`telemetry` is the concrete `ObservabilityPort.telemetry()`; under
`NoopObservability` (otel off) it is the inert NOOP surface, so the decorator is
transparent when OTel is disabled.

## Consequences

- **One place, five consumers.** Every append in the control plane is now
  instrumented; no call-site changes were needed (the wrapper is a drop-in
  `EventJournalPort`).
- **No framework in the shared package.** `@cases/event-journal` stays
  dependency-free; the OTel surface lives in the adapters layer where depcruise
  permits it.
- **Readiness probe stays uninstrumented.** The probe is a read (`lastSequence`)
  outside any run trace; wrapping it would add a span with no parent and no
  run correlation. It keeps the raw journal.
- **`appendIdempotent` returns the wrapped shape.** It returns
  `{ event, alreadyApplied }`; the decorator instruments the inner call and
  returns the wrapper unchanged (the `cases.event.sequence` attribute is read
  from `stored.event`).
- **Live-proof required.** Two integration cases stand up a real `OtelObservability`
  (real `NodeSDK`) + a real `InMemoryJournal` inner wrapped by a real
  `TelemetryEventJournal` + a real OTLP collector: a successful `append` /
  `appendExpected` (span + duration metric, real `cases.event.sequence=1/2`)
  and a stale-`appendExpected` failure (`status.code==ERROR` + the failures
  counter).

## Alternatives considered

- **Instrument each call-site.** Rejected: scatters the span + metrics across
  five modules; drift risk; the spec asks for one journal-append signal.
- **Add the span inside `SqliteEventJournal` / `InMemoryJournal`.** Rejected:
  would push a framework dep into the shared hexagonal port package, breaking
  ADR-0004 and forcing OTel on every package consumer.
- **Use a slice-local telemetry mirror (like the run orchestrator's
  `RunTelemetry`).** Not needed: the decorator is an adapter, and the
  `core-no-framework` rule does not cover the adapters layer, so it can import
  the canonical `@cases/observability` `Telemetry` type directly.
