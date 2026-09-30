# ADR-0001: Modular monolith

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor (human operator), Charles (coding agent)

## Context

The specification requires a single deployable control plane with multiple
vertically-owned capabilities (VSM governance layers, per-slice application
code) while remaining a single-user, loopback-only workstation system. The
spec names a "TypeScript modular monolith" with a pnpm workspace.

## Decision

CASES is built as a pnpm workspace monorepo with two deployable apps
(`apps/control-plane`, `apps/web`) and shared kernel packages under
`packages/`. Vertical slices live inside `apps/control-plane/src/slices/<name>/`
with strict hexagonal layering (domain → application → ports → adapters).
Only `apps/control-plane/src/bootstrap/` may instantiate concrete adapters.

Code is NOT promoted into `packages/` until a second consumer exists and an
ADR records the promotion. The initial `packages/` contain only what Slice 0
genuinely requires: contracts (schemas + OpenAPI), constitution, event-journal
interfaces, observability spans/metrics constants, testing helpers,
configuration loading.

## Consequences

- Single process, single SQLite database, single deployment unit.
- Architectural boundaries are enforced by dependency-cruiser rules in CI,
  not by process isolation.
- Recursion (local VSM per future workcell) is implemented as modules, not
  services — consistent with spec §VSM "Recursion".
