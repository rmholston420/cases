# CASES — Slice 2 Recommendations

**Generated:** 2026-10-01

Recommendations for what to build next, derived from the Slice 1 audit
([coverage](./coverage-report.md), [accessibility](./accessibility-report.md),
[dependency/SBOM](./dependency-audit-and-sbom.md), [known
limitations](./known-limitations.md)). Ordered by **ROI** (impact ÷ cost), which
is the working order — not alphabetical. Each item cites the evidence that
motivates it.

---

## Tier 1 — highest ROI, lowest cost (do first)

### S2.1 — Wire the dependency audit + SBOM into the gate

**Impact:** High (supply-chain safety is a hard requirement; right now it's
manual). **Cost:** Low.
Move `pnpm audit --prod` from the optional `check:all` into the standing gate,
and add an SBOM-staleness check (regenerate from the committed lockfile, fail if
`docs/reports/sbom.cyclonedx.json` differs). Concretely: add a `pnpm sbom`
script (wrapping `@cyclonedx/cdxgen -t pnpm`) and a `pnpm sbom --check` leg to
`check:all`/CI. Closes known-limitation §8.

### S2.2 — Automated accessibility gate

**Impact:** High (the a11y baseline is human-audited and can regress silently).
**Cost:** Low–Medium.
Add `eslint-plugin-jsx-a11y` to the existing ESLint config (build leg, zero
runtime cost) and/or run `axe-core` against the built UI in the Playwright suite
(`pnpm test:e2e`). This converts the [accessibility
report](./accessibility-report.md) from a one-time manual audit into a gate.
Closes known-limitation §7.

### S2.3 — Set a coverage floor + fill the cheapest gaps

**Impact:** Medium–High (prevents coverage regression; the web and constitution
branches are the weakest). **Cost:** Low.
Add a Vitest `coverage.thresholds` (e.g. `lines ≥ 75`, `functions ≥ 77` to lock
in the current state, `branches` as a ratchet). Then, cheapest first: unit tests
for `scripts/db-recover.ts` (10.3%), the `packages/constitution` policy
branches (12.5% branch), and a small frontend test project for the `apps/web`
reducers (`stream.ts` 0%, `agui.ts` 49.1%). Closes known-limitation §6.

---

## Tier 2 — medium ROI, medium cost

### S2.4 — Make `threadId` durable

**Impact:** Medium (the GUI shows it; rebuilds lose it). **Cost:** Low.
Journal `threadId` on the `cases.run.requested.v1` mandate and surface it through
`RunRecord` via the **exact ADR-0030 pattern** (additive, read-model, legacy→null)
— no `runs`-table column, no migration. This is the proven, safe path for a new
per-run field. Closes known-limitation §1.

### S2.5 — Surface per-run S2 (lease) / S3 (admission) governance

**Impact:** Medium (makes the VSM strip honest instead of "held"). **Cost:**
Medium.
Expose per-run lease/admission state as discrete `RunRecord` fields (again via
the ADR-0030 read-model pattern, sourced from the mandate) and drive the
Evidence-pane VSM strip from them. Closes known-limitation §4.

### S2.6 — A hermetic "finding fires" integration test

**Impact:** Medium (proves the audit→algedonic→readiness-degradation chain end
to end, not just the clean path). **Cost:** Low–Medium.
A deterministic test that forces a finding condition (over-budget or forbidden
capability) and asserts: the finding is journaled, the algedonic signal raised,
readiness degraded, and the OTel counter fires (G4c3/ADR-0025 already instruments
it). Complements the existing degraded-run tests. Addresses known-limitation §5.

---

## Tier 3 — higher cost, schedule later

### S2.7 — Frontend test project (render + interaction coverage)

**Impact:** Medium (the 38% web coverage is the single biggest hole). **Cost:**
Medium.
Add a `jsdom` (or component-level) Vitest project for `apps/web` covering the
run-stream reducer and the three panes' render states (empty, loading, error,
streaming, completed). Distinct from S2.3's cheap unit slices — this is the
structural fix that makes the web's 38% climb meaningfully.

### S2.8 — Live-smoke / E2E in CI with a real model

**Impact:** Medium (catches model/endpoint regressions). **Cost:** Medium–High
(needs GPU + model in the CI environment).
Run `pnpm smoke:live` and `pnpm test:e2e` in a scheduled/nightly CI job that has
the `:8090` model, as a canary — keep them out of the fast per-commit gate
(known-limitation §9). Wire the smoke digest into the CI log for trend-tracking.

### S2.9 — Multi-instance journal safety (only if scaling out)

**Impact:** Low (single-instance today). **Cost:** High.
If a multi-instance deployment is ever required, add an external lock or leader
election around the single-writer journal (known-limitation §10). Do not do this
speculatively.

---

## Explicit non-recommendations (and why)

- **Adding columns to the journal `runs` table** — no. The checksum-pinned
  migration (`scripts/migrate.ts`) would break live DBs. All new per-run fields
  go through the read-model (ADR-0030 pattern) — see S2.4/S2.5.
- **An esbuild/bundled `dist` build of the control plane** — no. The whole repo
  is a source-consumed modular monolith (ADR-0029); the two-app root `build` +
  `node --import tsx` run model is deliberate and fresh-checkout-proven.
- **Raising the audit-finding threshold** — no. The audit is real and correct;
  the "none recorded" state on a clean run is the honest result, not a gap to
  paper over (known-limitation §5).
