# ADR-0017: Journal backup, integrity recovery, and durable projection rebuild

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: reliability
parity with Tektos-Ultima)

## Context

DoD audit row **Reliability 7** flagged three missing reliability primitives:
"Backup, recovery, projection rebuild documented & tested." WAL durability was
tested (a journal reopens and continues its hash chain) but none of the
operations an operator actually needs when something goes wrong existed:

1. **No online backup.** The journal file is the system of record (every run's
   full lane, the audit chain). There was no way to copy it while the
   control-plane was live, and no test proving a copy was a self-consistent,
   standalone database.
2. **No integrity check / recovery.** A tampered or truncated journal was
   detected by the auditor only _at audit time_ — an operator had no command to
   sweep every run's chain, see exactly which runs are broken, or restore from
   the last good backup. `package.json` even referenced `scripts/db-recover.ts`
   which did not exist.
3. **No durable read model.** After a restart the API read path
   (`getRunRecord` / `listRuns` / `readEvents`) is backed by the orchestrator's
   in-memory `Map`, which is empty on boot. Runs that existed before the
   restart were durable in the journal but **invisible** to the GUI and API —
   a hard 404 / empty list. ADR-0016 closed the journal lanes but did nothing
   to repopulate the read model.

## Decision

Three cooperating primitives, each in the layer that owns it:

### 1. Online backup — `SqliteEventJournal.backup(targetFile)` (ADR-0004 substrate)

Uses SQLite's `VACUUM INTO ?`, which produces a **standalone, self-consistent**
copy of the database — valid even while the source is open and in WAL mode.
The copy is a full independent journal file (schema + all event rows + run
rows), not a live pointer. This is the substrate: it belongs in the
`@cases/event-journal` package, not in any slice.

### 2. Integrity sweep + restore — `scripts/db-recover.ts` (ops tooling)

A standalone CLI that opens the journal file _read-only_ (a separate connection;
does not disturb a live control-plane) and runs `verifyAllChains()` — the same
per-run hash-chain verification the live auditor uses (ADR-0015 convention), so
there is **one source of truth** for what "integrity" means. Flags:

- `--check` — report every run whose chain is broken (exit non-zero if any).
- `--restore <backup> --db <live>` — after a `--check` failure, replace the
  live file with a previously-taken good backup.
- `--db <path>` — target journal file (defaults to `$CASES_DB_PATH`).

`verifyAllChains()` is **synchronous** and returns
`Array<{ runId, ok, error? }>`, so a sweep is a deterministic read, not a
blocking audit. The CLI has a `main()` run-guard (`import.meta.url` check, the
same pattern as `scripts/allocate-ports.ts`) so importing the module in tests
does not execute the CLI.

### 3. Durable projection rebuild — `rebuildProjections(journal)` (run slice)

On composition, after ADR-0016's orphan sweep (which guarantees every lane is
terminal), rebuild the orchestrator's read model from the journal:

- For each run id from `journal.listRuns()`, read the full lane.
- **Skip rejected lanes** — a run denied at admission never receives a
  `cases.run.requested.v1` event (denial precedes run creation), so it carries
  no mandate and cannot become a `RunRecord`.
- Extract the **mandate** from the `cases.run.requested.v1` payload
  (`model`, `policyVersion`, `temperature`, `userPrompt`, `budget`).
- **Replay** the lane to derive final `status` and, for terminal runs,
  `terminalReason` / `terminalAt` (terminal = `completed` | `failed` |
  `cancelled`; `audit.completed` is _not_ terminal).
- `threadId: null` — **documented limit.** `threadId` lives only in the
  in-memory `Run` aggregate and is never journaled, so a durable projection
  cannot recover it. The GUI shows it as absent rather than fabricating one.

The orchestrator gains a read-only `restored` map and a `restoreProjections()`
seam; its read paths (`listRuns`, `getRunRecord`, `readEvents`) merge live runs
with restored ones (live wins on id collision). `readEvents` is relaxed to
accept restored ids, so SSE replay of a restored run still streams its fully
durable events from the journal. Composition rebuilds + restores at boot and
exposes `restoredRuns: number` on the root; `start.ts` logs it (mirroring the
ADR-0016 orphan-recovery log).

## Consequences

- **DoD Reliability 7 → PASS.** All three primitives exist, are documented, and
  are tested.
- **`threadId` is a first-class, documented gap** in the durable read model,
  not a silent loss. (If it must survive restart, a future ADR would journal it
  on the `requested` event.)
- **No new event type** is introduced by rebuild — it is a pure reader over the
  existing lane vocabulary, so the audit chain and ADR-0016 recovery are
  untouched.
- **Rejected runs remain unqueryable by id** (consistent with the live path,
  which also never created a `RunRecord` for them); they are fully present in
  the journal and audit chain.
- **Rebuild is idempotent and order-independent** — the read model is
  derived, never mutated; `listRunsSync` orders by `MIN(created_at), run_id`
  for determinism and the projection orders most-recent-first by `requestedAt`.

## Alternatives considered

- **(a) Reconstruct the read model at read time (lazy)** — rejected: every
  `GET /runs` would replay the whole journal; eager rebuild at boot is O(runs)
  once and testable.
- **(b) Persist `RunRecord` to a second table** — rejected: that is a second
  system of record that can diverge from the journal; deriving the read model
  from the journal keeps a single source of truth.
- **(c) Have `db-recover.ts` re-implement the hash check inline** — rejected:
  a second hash implementation is exactly how ADR-0015's round-trip bug was
  born; reusing `verifyAllChains()` keeps one convention.
- **(d) Make `threadId` durable by adding it to the `requested` payload now** —
  rejected for this ADR: it changes the event schema and re-frames existing
  lanes; recorded as a candidate follow-up instead.

## Verification

- `packages/event-journal/tests/integration/backup.test.ts` — `VACUUM INTO`
  copy reopens as a standalone journal; copy's chains verify; copy is
  independent of further writes to the source.
- `scripts/db-recover.unit.test.ts` — 4 tests: clean journal passes the sweep;
  a tampered envelope is reported broken; a garbage-bytes file throws; an
  empty (0-run) journal passes.
- `apps/control-plane/tests/unit/run-projection.test.ts` — 11 tests: completed /
  failed / cancelled replay, rejected-lane skip, most-recent-first ordering,
  `threadId: null`, and the orchestrator `restoreProjections` merge (live wins
  on collision; restored runs serve via `listRuns`/`getRunRecord`/`readEvents`).
- `apps/control-plane/tests/integration/projection-rebuild-sqlite.test.ts` — real
  SQLite restart: write two finished lanes, close (death), reopen, rebuild;
  assert one `RunRecord` per run, correct status/terminalReason/model/policyVersion,
  ordered by `requestedAt`, and stability across repeated rebuilds.
- Full gate: 176 tests pass, eslint 0, depcruise 0/57 modules, `tsc --noEmit`
  clean (app + scripts projects).
