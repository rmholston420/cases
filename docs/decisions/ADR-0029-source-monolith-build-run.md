# ADR-0029: Source-monolith build/run model — fixing the root `build` and `start`

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation + optimal-choice selection, per the user's
"make the optimal choice"), Lama (live tests over mocks; `pnpm check` must pass
end-to-end, not just exit-0).
**Related:** ADR-0027 (G5 operator scripts), ADR-0028 (G6 browser E2E). Closes the
build leg of G7 (Engineering 1, `pnpm check` passes) and the build sub-item of G9
(Engineering 2, clean-checkout build).

## Context

G7's exit criterion is "`pnpm check` runs end-to-end." The canonical gate is
`format:check && lint && typecheck && test:unit && test:contract &&
test:integration && test:architecture && build`. After the G7 prettier reformat,
every leg passed **except the final `build` leg**:

```
$ pnpm --filter "./packages/*" build && ...
Error: ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL
  × "pnpm recursive exec" failed in .../packages/  │ configuration
```

Root cause (pre-existing, from bootstrap `061a24a`; the G7 prettier pass left
`package.json` byte-identical):

1. **The root `build` demanded a build from 6 packages that deliberately have
   none.** `packages/*` (configuration, constitution, contracts, event-journal,
   observability, testing) all expose `main`/`types`/`exports` →
   `src/index.ts`, have **no `build` script**, and are consumed **as TypeScript
   source** by the app and the toolchain. They are source-consumed by design — a
   modular monolith, not a multi-package dist build.

2. **The compiled app `dist` did not actually run.** Live test:
   `node apps/control-plane/dist/start.js` →
   `ERR_MODULE_NOT_FOUND …/packages/event-journal/src/envelope.js`. The app's
   `tsc` output imports `@cases/event-journal`, which resolves (via `exports`) to
   the package's **`.ts` source** — and those packages use the `.js`-suffixed
   relative-import convention (`from "./envelope.js"` while the file is
   `envelope.ts`), which **only tsx resolves** (plain Node, even with type
   stripping, wants `envelope.js` on disk). So `pnpm start`
   (`node dist/start.js`) was broken from a clean checkout — a separate, deeper
   defect than the failing `build` leg.

So the system's **actual, proven runtime model is source-run via tsx**: `pnpm dev`
already launches the plane as `node --import tsx apps/control-plane/src/start.ts`
(and it is the running process on :8420), and every operational command in
`docs/ops/operations.md` is `node --import tsx …`. The only journal dependency is
Node 24's **`node:sqlite` builtin** (no native module), so source-run has no native
build step.

## Decision

**Align the build/run scripts with the source-monolith architecture the codebase
already uses**, rather than force a compiled/bundled deployment model. Two
edits, both in `package.json`:

1. **Root `build`** builds only the two packages that actually have build scripts
   (the apps): `pnpm --filter cases-control-plane build && pnpm --filter cases-web
build`. It no longer demands a build from the 6 source-consumed `@cases/*`
   packages.
2. **`start`** runs from source via tsx — the same command `pnpm dev` already uses
   for the plane: `node --import tsx apps/control-plane/src/start.ts` (root) and
   `node --import tsx src/start.ts` (control-plane). The control-plane `main`
   field is corrected to `src/start.ts` for coherence.

**Rejected alternatives** (with the concrete reasons they lose on the facts):

- **Bundle the control-plane with esbuild** (self-contained `dist`, matches how
  the web app builds via vite). Rejected because the composition root resolves
  **6 security-relevant config paths** (constitution, the config schema, the
  constitution schema, `ports.json`, `default.yaml`) plus the run-request schema
  via `import.meta.url + "../../../../"` (depth = 4 below the repo root). A flat
  `dist/start.js` sits **one level shallower**, so `../../../../` would resolve to
  the **OS filesystem root** instead of the repo root — breaking every config load.
  Fixing that means refactoring security-relevant path resolution, adding an
  esbuild dependency, and imposing a deployment model the architecture was never
  designed for. High risk for a gate-pass.
- **Compile the 6 `@cases/*` packages to `dist`** with dual-condition exports
  (dist for plain node, source for tsx dev). Rejected because plain Node **and**
  tsx set the _same_ `node` + `import` module conditions — there is **no clean
  exports condition** that gives "dist to plain node, source to tsx" without a
  custom loader or a `tsx`-specific condition. This spreads fragile config across
  6 packages to solve a problem the source model doesn't have.

The source model needs **no** new dependency, touches **no** security-relevant
path code, and matches every other command in the repo (dev, ops, db:recover,
migrate, smoke:live all use `--import tsx`). It is the lowest-risk way to make
both `pnpm check` **and** `pnpm start` genuinely work from a clean checkout.

## Consequences

- `pnpm check` passes **end-to-end** (exit 0): format:check, lint, typecheck,
  204 tests (unit 120 + contract 8 + integration 76), depcruise 0, and the `build`
  leg (control-plane `tsc` → `dist`, web `vite build` → `dist`).
- `pnpm start` runs the plane from source. **Live proof** (scratch journal via
  `CASES_DB_PATH`, port :8420 held by the running plane): the process resolved the
  full source graph, opened the journal, ran orphan recovery, and completed
  **projection rebuild** (`restored run read models from the durable journal`,
  count 8) — then failed with `EADDRINUSE 127.0.0.1:8420`. The failure mode moved
  from "can't import `envelope.js`" to "port busy" — proving the module-resolution
  defect is gone and the app reaches the HTTP bind.
- The app's `tsc -p tsconfig.build.json` still runs (it type-emits to `dist/`), so
  a compiled artifact continues to exist for inspection; it is simply no longer the
  `start` entrypoint.
- **Remaining (G9, not this ADR):** a _literal_ fresh-checkout `pnpm install` build
  has not been run (the build-script defect that made it impossible is now fixed and
  build+start are verified, but a from-scratch install is the one outstanding step);
  plus the other two G9 sub-items (constitution digest on the run, malformed-SSE
  test). G9 therefore stays PARTIAL.
