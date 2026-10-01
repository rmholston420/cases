# ADR-0016: Orphan-run recovery on journal open

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: reliability
parity with Tektos-Ultima)

## Context

DoD audit row **Reliability 6** flagged a restart gap: when the control-plane
process dies (crash, OOM, `SIGKILL`, or manual restart) while a run is mid-flight,
the durable journal keeps a lane that never reaches a terminal event
(`cases.run.completed.v1` / `cases.run.cancelled.v1` / `cases.run.failed.v1`).
Consequences left unaddressed:

1. **G3's projection rebuild** (project the journal back into an API read model)
   would surface a run that is *permanently* non-terminal — the GUI shows a run
   spinning forever.
2. Any consumer that derives "active run" from the journal (watchers, the
   readiness probe's run lane) sees the same phantom.
3. The run's lease was held in memory (`InMemoryRunLeaseTable`) and vanished with
   the process, so no lease-renewal will ever release it — nothing else can
   terminalize the lane.

The API read path itself is unaffected by design: `getRunRecord` is backed by an
in-memory `Map` in the orchestrator, so after restart the API simply 404s for
those run ids (they never reappear as "active" in the GUI). The defect is in the
*journal*, the system of record.

## Decision

On composition (journal open, before the HTTP shell accepts traffic), run a
recovery sweep:

1. `journal.listRuns()` enumerates every run id in the journal (new port method;
   both adapters implement it — InMemory from its per-run lane map, SQLite via
   `SELECT DISTINCT run_id ... ORDER BY MIN(sequence)`).
2. For each run whose lane **contains no terminal event**, append one terminal
   event: `cases.run.failed.v1` with
   `data: { terminalReason: "failed", errorCode: "orphan-recovered",
   recovered: true, recoveredNote: "closed on journal open: no terminal event
   recorded" }`.
3. The append goes through `journal.appendExpected(expected=lastSequence)`, so
   the sweep can never silently clobber a lane a still-live writer extended
   between enumeration and write (optimistic concurrency; a `SequenceConflictError`
   is reported as a skip, not swallowed).
4. `policyVersion` on the recovered event is **reused from the lane's last
   event** (not re-resolved from the current registry) — the lane stays
   internally consistent for the audit chain's `policy_version_mismatch` check
   (ADR-0013's exact-recomputation convention), and a policy bump that happened
   during downtime must not retroactively change a dead lane's framing.
5. The sweep is **idempotent**: after recovery the lane contains a terminal
   event, so a second sweep (next restart) skips it with
   `skipReason: "already-terminal"`.
6. Recovered run ids are exposed on the composition root
   (`recoveredOrphans: readonly string[]`) and logged at startup.

Terminal detection scans the *whole* lane, not just the last event:
`cases.audit.completed.v1` legitimately lands *after* `cases.run.completed.v1`
(G1c), so "last event is non-terminal" is not equivalent to "run is non-terminal".

## Consequences

- **G3 unblocked**: the journal is now guaranteed fully-terminal at boot;
  projection rebuild can assume every run has exactly one terminal event
  (recovery's `appendExpected` guarantees at most one appended, the lane had
  none).
- **New port surface**: `EventJournalPort.listRuns(): Promise<string[]>` —
  required by both recovery and G3. Both adapters plus the test double
  (`CorruptingJournal`) implement it.
- **Recovery writes are journaled and audited**: the terminal event is a normal
  lane member — hash-chain member (ADR-0015 convention), visible to `read()`,
  projected by G3. The recovered run's terminal audit (run at next composition
  if G2c's ordering changed) will see `errorCode: "orphan-recovered"` and can
  distinguish recovered failures from executor failures downstream.
- **No cross-process lock required**: the sweep runs in the single-process
  control-plane before serving; a second instance opening the same file would
  race on `appendExpected` and lose (correct — one instance owns the lane).
- **Scope boundary**: recovery does NOT release external leases, stop in-flight
  inference calls, or notify the orchestrator (its in-memory state is empty by
  definition after a restart — there is nothing to cancel). Those are
  executor-lifecycle concerns outside the journal's scope.

## Alternatives considered

- **(a) Mark orphans as "zombie" without terminalizing** — rejected: leaves a
  permanently non-terminal lane in the journal, which G3 and any journal-level
  query must special-case forever.
- **(b) Delete the orphan's lane** — rejected: destroys operational history
  (check 15, DoD audit); the run happened and its partial lane is evidence.
- **(c) Recovery at run-read time (lazy)** — rejected: the first reader
  pays the write cost, and a lane can stay phantom across many restarts if
  never read. Eager sweep at open is uniform and testable.
- **(d) New event type `cases.run.recovered.v1`** — rejected: it would have to
  be terminal itself, doubling the terminal vocabulary and every projection
  switch; `failed` + a discriminating `errorCode` keeps the state machine
  closed.

## Verification

- `apps/control-plane/tests/unit/orphan-recovery.test.ts` — 6 unit tests:
  recovery, idempotency, already-terminal (completed + cancelled), multi-run
  independence, empty journal.
- `apps/control-plane/tests/integration/orphan-recovery-sqlite.test.ts` — real
  SQLite restart scenario: close journal (death), reopen, recover, assert lane
  ends at `failed/orphan-recovered`, **journal `verifyChain()` accepts the
  extended lane**, and the auditor's exact `computeEventHash` recomputation
  validates every event including the recovered one; second restart idempotent.
