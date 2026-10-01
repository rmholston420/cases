# ADR-0014: audit finding → algedonic trigger mapping

## Status

Accepted (2026-10-01)

## Context

The S3* auditor (`RunAuditor`) inspects a finished run's durable event
history and emits findings, each carrying a stable machine code and a
severity (spec §S3* Audit Rules). Spec §S3* requires that a run whose
audit finds a **critical** inconsistency raise an algedonic signal and
degrade process readiness — but the auditor's finding codes and the
constitution's algedonic trigger set (`ALGEDONIC_TRIGGERS_V1`) are two
separate vocabularies:

- 13 finding codes (`requested-count` … `missing-correlation`), each
  describing _which audit check_ failed.
- 8 algedonic triggers (`policy_bypass_attempt` …
  `sandbox_integrity_failure`), each describing _what kind of threat_
  occurred.

`AuditCompletionService` therefore needs a deterministic mapping from
finding code to trigger. This ADR records the mapping and, in particular,
the two non-obvious choices: the severity assignment per code, and why
`rejected-run-started` is a policy-bypass attempt rather than an audit
failure, and why unmapped codes fall through to `audit_journal_failure`.

The spec names the finding codes and severities but does not prescribe the
trigger mapping — that is the application's judgment. We choose the
smallest safe assignment: each finding maps to the trigger that best
describes its underlying threat, and the fallback is a trigger that means
"the audit record itself needs a human," never a guess about cause.

## Decision

### Severity per finding code

The auditor assigns severity by the threat the failed check implies
(`audit-service.ts`, `this.finding(...)`):

| Code                      | Severity     | Rationale                                                                                                                                                                                 |
| ------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rejected-run-started`    | **critical** | A run the policy denied produced start or terminal events — the run executed despite a S5 denial. The policy decision is no longer authoritative; this is an attempted **policy bypass**. |
| `sequence-gap`            | **critical** | Sequences are non-contiguous — the durable record is missing or duplicated. The replay that the evidence model depends on no longer validates.                                            |
| `hash-chain-break`        | **critical** | An event's stored hash does not match its envelope under the chain — the store was tampered with or corrupted. The record is untrustworthy.                                               |
| `reasoning-persisted`     | **critical** | Raw model reasoning reached the journal while policy is `discard` (Slice 1 is always discard) — the containment boundary between the model and the durable record was crossed.            |
| `requested-count`         | error        | Structural count mismatch (expected 1 requested). Integrity defect, not a bypass.                                                                                                         |
| `admitted-count`          | error        | Structural count mismatch (expected 1 admitted).                                                                                                                                          |
| `terminal-count`          | error        | A started run did not end exactly once.                                                                                                                                                   |
| `projection-mismatch`     | error        | The terminal projection disagrees with the terminal event.                                                                                                                                |
| `message-pairing`         | error        | A completed message has no matching start (or vice versa).                                                                                                                                |
| `cancellation-order`      | error        | `run.cancelled` without a preceding request.                                                                                                                                              |
| `usage-over-budget`       | error        | Recorded usage exceeds the admitted token budget.                                                                                                                                         |
| `policy-version-mismatch` | error        | An event carries a policy version that does not match the run's.                                                                                                                          |
| `missing-correlation`     | error        | An event's correlationId is missing or wrong.                                                                                                                                             |

`critical` is reserved for findings that mean **the durable record or the
policy's authority cannot be trusted** (bypass, corruption, or containment
breach). Every other inconsistency is `error` — a real integrity defect that
degrades the run's audit outcome but does not, by itself, indicate a threat
requiring readiness degradation. Only `critical` raises an algedonic signal
(spec: only critical raises and degrades), so this split is what decides
which runs disturb the process.

### Finding code → algedonic trigger

`FINDING_CODE_TO_TRIGGER` (`algedonic-signal.ts`) maps the four critical
codes — the only ones that raise — to the trigger that names their threat,
and the error codes to a conservative default:

| Code                                                                                                                                                                      | Trigger                     | Why                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rejected-run-started`                                                                                                                                                    | `policy_bypass_attempt`     | The denied run executed; the policy decision was bypassed. This is the one finding that is _not_ a store-integrity failure — it is an authority failure.                                                                                                                             |
| `sequence-gap`                                                                                                                                                            | `event_sequence_corruption` | Non-contiguous sequences = corrupted event sequence.                                                                                                                                                                                                                                 |
| `hash-chain-break`                                                                                                                                                        | `event_sequence_corruption` | A broken hash chain = corrupted event sequence (the chain _is_ the sequence's integrity proof).                                                                                                                                                                                      |
| `reasoning-persisted`                                                                                                                                                     | `sandbox_integrity_failure` | The model's output contained the durable sandbox; the sandbox boundary failed.                                                                                                                                                                                                       |
| `requested-count`, `admitted-count`, `terminal-count`, `projection-mismatch`, `cancellation-order`, `usage-over-budget`, `policy-version-mismatch`, `missing-correlation` | `audit_journal_failure`     | Error-severity structural defects: they never raise (only critical does), so the trigger is a fallback label for "the audit record is inconsistent." We use `audit_journal_failure` — the trigger that means "the audit record itself needs a human" — rather than guessing a cause. |

### The fallback default

`triggerForFindingCode` returns `FINDING_CODE_TO_TRIGGER[code] ??
"audit_journal_failure"`. The map is typed `Record<AuditFindingCode, …>`, so
today every code is explicit and the `??` is unreachable. It exists for the
future: when a new audit check adds a code, the compiler forces the map to
be extended, but if a code were ever added to the domain union and the map
was not updated in the same change, the trigger falls through to
`audit_journal_failure` — a conservative "the audit record is suspect"
signal — **not** a guess about the underlying cause and not a silent
no-op. An unclassifiable integrity threat is surfaced, never silenced.

## Consequences

- `AuditCompletionService` raises exactly one algedonic signal per critical
  finding, with the threat-named trigger, and degrades readiness for each.
  Error-severity findings are journaled (`cases.audit.finding-raised.v1`) and
  counted into the run's audit outcome but never raise.
- The two non-obvious mappings are now justified in one place:
  `rejected-run-started` is an authority failure (`policy_bypass_attempt`),
  and corruption findings share `event_sequence_corruption` because the hash
  chain and the sequence are two views of the same durable order.
- Adding a finding code is a two-line change (domain union + map entry) and
  is enforced by the `Record` type; the `??` fallback is a safety net, not
  an expected path.
- The integration test `audit-terminal.test.ts` proves the wiring end-to-end:
  a corrupted store yields a critical `hash-chain-break` finding →
  `event_sequence_corruption` signal → readiness degradation on the
  inference component, while clean/failed/cancelled runs audit `passed` with
  no signal and healthy readiness.
