# CASES Slice 1 — Known Limitations

**Generated:** 2026-10-01

This is an honest register of what Slice 1 does **not** do or does not yet
guarantee — with the root cause and the follow-up for each. None of these are
defects in the shipped paths; they are boundaries of the current scope. Cross-
references point at the report that carries the detail.

---

## Durable-state / journal

### 1. `threadId` is not journaled (rebuilds to `null`)

`threadId` exists only in the in-memory `Run` aggregate — it is not part of the
`cases.run.requested.v1` mandate. So a run record rebuilt from the journal
(after restart or via the restore path) carries `threadId: null`. The GUI renders
it as **absent**, never fabricated. Every other field of the run record is fully
recovered.

- **Root cause:** the checksum-pinned journal schema (`scripts/migrate.ts` v1 over
  `CORE_SCHEMA`) does not journal `threadId`, and the `runs` summary table cannot
  gain columns without a new migration (which would trip the "never auto-migrates
  a drifted schema" guard on live DBs).
- **Follow-up:** a follow-up ADR that journals `threadId` on the `requested` event
  (the same mechanism Governance 1 used for the constitution fields — ADR-0030).

### 2. The `runs` summary table is checksum-pinned — read-model changes go elsewhere

Because `migrate.ts` v1 is checksum-pinned, you **cannot** add columns to the
journal `runs` table without breaking live databases. Additive run-record fields
must be surfaced through the **read model** (`RunRecord` + its two producers:
live `toRecord()` and restore `rebuildProjections()`), reading the value from the
durable `requested` mandate. This is exactly how the constitution version/digest
was added (Governance 1, ADR-0030).

- **Follow-up:** none required for correctness — this is a design constraint to
  respect. Any new per-run field should follow the ADR-0030 pattern.

### 3. Rejected runs are not projected into the read model

A run denied at admission never receives a `cases.run.requested.v1` event, so it
has no mandate and is not surfaced in the GUI run list. This is consistent with
the live path (which also never created a `RunRecord`). The rejected run **is**
fully present in the journal and the audit chain.

- **Follow-up:** none — intended. Surface a "rejected runs" view only if needed.

---

## Governance observability

### 4. Per-run S2 (lease) and S3 (admission) are not surfaced as discrete fields

The Evidence pane's VSM status strip renders S2/S3 as **"held"** rather than
"complete" because the Slice 1 `RunRecord` does not expose per-run lease/admission
as discrete fields. S1 (executive) and S4 (regulator) are system-level and hold
for the whole session; S3* (audit) is complete with no findings raised.

- **Root cause:** per-run governance state is not yet a first-class field on the
  run record.
- **Follow-up:** Slice 2 — surface per-run lease/admission fields (see
  [Slice 2 recommendations](./slice-2-recommendations.md)).

### 5. Slice 1 emits no S3* audit findings

The audit chain runs (`RunAuditor`, 15 checks) and journals
`cases.audit.completed.v1` on every terminal run, but Slice 1's workload does not
trigger the finding conditions (e.g. over-budget, forbidden capability), so the
"audit findings" row is a designed **"none recorded"** state — not an invented
pass. The audit machinery is real and tested; it simply has nothing to flag on a
clean run.

- **Follow-up:** the audit-telemetry lane (G4c3, ADR-0025) already instruments
  findings into OTel; a synthetic over-budget/forbidden run in CI would exercise
  the finding→signal path end-to-end (partially covered by the degraded-run
  integration tests).

---

## Test coverage

### 6. No coverage floor; the web, configuration, and operator CLI are thinly covered

Overall coverage is **74.06% stmts / 64.52% branches / 77.05% funcs / 75.29%
lines** (see [coverage-report.md](./coverage-report.md)). The control plane
(84.2%) and event journal (76.8%) are well covered; the gaps are:

- `apps/web` — 38.0% (no frontend unit-test project; the browser is covered by
  Playwright E2E, which does not feed the V8 coverage report).
- `packages/configuration` — 0% and `apps/control-plane/src/bootstrap/composition.ts`
  — 29.3% (composition-time wiring that only runs under a full app boot, outside
  the instrumentation window).
- `scripts/db-recover.ts` — 10.3% (operator CLI; validated by the live recovery
  path, not the unit suite).
- `packages/constitution` — 12.5% **branch** coverage (statements are fine; the
  per-clause policy branches are only partially walked).
- **Follow-up:** add a frontend test project, a coverage floor, and unit tests
  for `db-recover.ts` / the constitution branches (see Slice 2 recommendations).

---

## Quality gates / process

### 7. No automated accessibility gate

The UI meets a solid a11y baseline (see [accessibility-report.md](./accessibility-report.md)),
but there is no `eslint-plugin-jsx-a11y` or `axe-core` in the gate, so it is
human-audited only and can regress.

- **Follow-up:** highest-ROI Slice 2 gate item.

### 8. `pnpm check` does not include the dependency audit or browser E2E

The canonical per-commit gate (`pnpm check`) is the fast set: format, lint,
typecheck, unit/contract/integration, architecture (depcruise), build. The
dependency audit and Playwright E2E live in **`pnpm check:all`**
(`pnpm check && pnpm audit --prod && pnpm test:e2e`) — the heavier, release-grade
gate. The committed SBOM is also **regenerated manually**, not checked for
staleness in CI.

- **Follow-up:** wire `pnpm audit --prod` + SBOM staleness + E2E into the
  default/CI gate (see Slice 2 recommendations).

---

## Runtime / environment

### 9. Live smoke and E2E require a running plane + a live GPU model

`pnpm smoke:live` (see [live-smoke-report.md](./live-smoke-report.md)) and the
`test:live` / E2E suites target a real control plane on `:8420` and a real LLM
on `:8090`. They are **canaries/post-deploy checks**, not hermetic unit tests —
they fail (not skip) if the plane or model is not up. The hermetic gate
(`pnpm check`) does not need them.

- **Follow-up:** none required — intended split between hermetic and live suites.

### 10. Single-writer journal; no cross-process lock

The journal is single-writer by design (one control-plane instance owns the file).
Backups via `VACUUM INTO` are safe while live, but **replacing** the file requires
stopping the plane first (see `docs/ops/operations.md` §2). There is no
cross-process lock to arbitiate two writers.

- **Follow-up:** none for a single-instance deployment; multi-instance would
  need an external lock/leader election.
