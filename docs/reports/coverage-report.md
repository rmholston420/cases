# CASES Slice 1 — Test Coverage Report

**Generated:** 2026-10-01 · `pnpm coverage` (Vitest + `@vitest/coverage-v8`)
**Scope:** full test run across `unit`, `contract`, and `integration` projects.
**Raw artifacts:** `coverage/coverage-final.json` (JSON), `coverage/clover.xml`,
`coverage/lcov.info` (regenerated on every `pnpm coverage`).

This report is a snapshot, not a gate — the repo currently enforces no coverage
floor (see [Known limitations](./known-limitations.md) and
[Slice 2 recommendations](./slice-2-recommendations.md)). The numbers below are
the ground truth for the last full run.

---

## Overall

| Metric     | Coverage | Count       |
| ---------- | -------: | ----------- |
| Statements |   74.06% | 1362 / 1839 |
| Branches   |   64.52% | 622 / 964   |
| Functions  |   77.05% | 309 / 401   |
| Lines      |   75.29% | 1289 / 1712 |

The control plane and the event journal — the load-bearing, correctness-critical
paths — are the best covered. The gaps are concentrated in the web frontend, the
operator script, and thin composition/wiring modules.

---

## Per-area rollup

| Area                     |  Stmts | Branch |  Funcs | Notes                                                                                       |
| ------------------------ | -----: | -----: | -----: | ------------------------------------------------------------------------------------------- |
| `packages/contracts`     | 100.0% | 100.0% | 100.0% | Pure schema/contract code — fully exercised by the contract suite                           |
| `apps/control-plane`     |  84.2% |  75.4% |  81.2% | The run slice + foundation + audit chain                                                    |
| `packages/event-journal` |  76.8% |  65.5% |  86.3% | Hash chain at 100%; SQLite + in-memory adapters carry the branches                          |
| `packages/constitution`  |  73.9% |  12.5% |  66.7% | Statements fine; branch coverage is the weak spot (see below)                               |
| `apps/web`               |  38.0% |  49.6% |  36.4% | Frontend — component render coverage is thin in Slice 1                                     |
| `scripts/db-recover.ts`  |  10.3% |   9.1% |  14.3% | Operator CLI — mostly covered by the live recovery test, not the unit suite                 |
| `packages/configuration` |   0.0% |   0.0% |   0.0% | Composition-time config loader — exercised only via full app boot, outside the coverage run |

---

## Strongest files (representative)

| File                                                       | Stmts | Why                                                          |
| ---------------------------------------------------------- | ----: | ------------------------------------------------------------ |
| `packages/event-journal/src/hash-chain.ts`                 |  100% | Per-run hash chain is the integrity core — every path tested |
| `apps/control-plane/.../run/domain/run.ts`                 | 96.4% | The `Run` aggregate + every terminal transition              |
| `apps/control-plane/.../run/application/run-projection.ts` | 89.5% | Restore-path rebuild incl. the nullable constitution fields  |
| `packages/contracts/**`                                    |  100% | Contract/validator surface fully pinned                      |

## Weakest files (coverage > 0, by statement %)

| File                                                                    | Stmts | Branch | Funcs |
| ----------------------------------------------------------------------- | ----: | -----: | ----: |
| `apps/control-plane/.../foundation/application/system-status.ts`        |  0.0% |   100% |  0.0% |
| `apps/web/src/lib/stream.ts`                                            |  0.0% |   0.0% |  0.0% |
| `packages/configuration/src/configuration.ts`                           |  0.0% |   0.0% |  0.0% |
| `scripts/db-recover.ts`                                                 | 10.3% |   9.1% | 14.3% |
| `apps/control-plane/src/bootstrap/composition.ts`                       | 29.3% |  10.0% | 40.9% |
| `apps/web/src/lib/agui.ts`                                              | 49.1% |  53.8% | 33.3% |
| `apps/control-plane/.../foundation/domain/capabilities.ts`              | 50.0% |   0.0% |  0.0% |
| `apps/control-plane/.../foundation/domain/policy-evaluator.ts`          | 50.0% |  25.0% |  100% |
| `apps/web/src/lib/use-run-stream.ts`                                    | 55.4% |  66.0% | 46.7% |
| `apps/control-plane/.../foundation/adapters/telemetry-event-journal.ts` | 57.1% |   100% | 57.1% |
| `packages/event-journal/src/in-memory.ts`                               | 61.4% |  60.9% | 66.7% |
| `packages/constitution/src/constitution.ts`                             | 73.9% |  12.5% | 66.7% |

## Where the gaps come from (grounded, not aspirational)

- **`packages/constitution` branch coverage (12.5%)** — the loader's statement
  path runs, but the many individual policy/permission branches inside the
  constitution document are only partially walked. The `constitutionDigest`
  surfacing work (Governance 1, ADR-0030) exercised the digest path, not every
  clause branch.
- **`apps/web`** — Slice 1 has no frontend test project; the browser surface is
  covered by the Playwright E2E suite (`pnpm test:e2e`), which does not feed the
  V8 coverage report. The `stream.ts` (0%) and `agui.ts` (49.1%) numbers reflect
  that the SSE frame reducer is exercised end-to-end by E2E + the integration
  journal-replay test, not by unit coverage.
- **`scripts/db-recover.ts`** — a CLI with real behavior; it is validated by the
  live recovery path and the journal's `verifyAllChains`, but not by unit tests.
- **`packages/configuration` + `composition.ts`** — composition-time wiring that
  only runs under a full app boot (`pnpm start` / the integration app), which is
  outside the coverage instrumentation window.

## How to regenerate

```sh
pnpm coverage                 # full unit+contract+integration run with coverage
# → coverage/coverage-final.json, coverage/clover.xml, coverage/lcov.info
```
