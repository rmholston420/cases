# ADR-0010: pnpm 12 minimumReleaseAge exclusions

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

pnpm 12.8.1 enforces two supply-chain policies at install time:

1. `minimumReleaseAge` — packages must be published for a minimum period
   before install. Several exact "newest stable" pins required by the
   spec's version policy were younger than the threshold at install time;
   pnpm wrote them into `pnpm-workspace.yaml` `minimumReleaseAgeExclude`.
2. Build-script approval — dependency lifecycle scripts are denied by
   default and must be explicitly approved per package. pnpm 12 records
   approvals under the `allowBuilds` key in `pnpm-workspace.yaml` (a map of
   package name → true; set by `pnpm approve-builds <pkg> -y`).

## Decision

Approve the following:

`minimumReleaseAgeExclude` (all spec-mandated "newest stable" pins, not
transitive dependencies):

- `@fastify/swagger@9.9.1` (spec: "newest stable Fastify")
- `vitest@5.0.3`, `@vitest/coverage-v8@5.0.3`, `@vitest/mocker@5.0.3`,
  `@vitest/spy@5.0.3` (spec: "newest stable Vitest")
- `dependency-cruiser@18.5.0` (spec: "newest stable dependency-cruiser")
- `lucide-react@1.49.0` (spec: "newest stable Lucide")
- `ignore@7.0.11` (transitive of dependency-cruiser; pinned to its required
  resolution so the lockfile stays exact)

`allowBuilds` (lifecycle scripts explicitly approved, per spec
"Use pnpm build-script approval; do not permit arbitrary dependency
lifecycle scripts"):

- `esbuild@0.28.2` — postinstall only copies the platform-native binary
  (Vite 8 / Vitest 5 build tooling; binary is content-addressed and the
  copy is verified at runtime by version check).
- `protobufjs@7.6.6` — postinstall regenerates a lightweight static wrapper
  for the OTLP protobuf definitions (OpenTelemetry OTLP HTTP exporters).

`better-sqlite3` requires no approval: it ships a prebuilt binary (no
lifecycle script runs).

Runtime toolchain: **Node v24.21.0** (newest 24.x LTS at bootstrap; spec
baseline table recorded 24.20.0) and **pnpm 12.8.1** (newest 12.x stable).
Recorded here because the spec's version policy ("newest stable") makes the
runtime choice part of the reproducible build.

## Consequences

- The lockfile remains exactly resolvable (`pnpm install --frozen-lockfile`
  passes CI) without weakening the supply-chain policy for the rest of the
  tree.
- Each entry is re-reviewable when the age window passes; removal is a
  routine cleanup, not a behavior change.
