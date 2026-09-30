# ADR-0007: TypeScript 5.x pin

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor (authorized via clarification), Charles

## Context

The specification requires "current compatible stable" TypeScript. At
bootstrap, the npm `latest` dist-tag for `typescript` is **7.0.2** — the new
native-compiler line. Its ecosystem is not yet stable: `typescript-eslint`
8.x declares peer support for `<6.1.0`, so the canonical lint stack cannot
consume TypeScript 7 as of this writing.

## Decision

Pin `typescript@5.9.3` — the newest release in the 5.x line, fully supported
by `typescript-eslint@8.71.0`, `vitest@5`, `vite@8`, `tsx@4`, and `@vitejs/plugin-react@6`.
All tooling configs target TS 5.x strict mode (`strict: true`,
`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`).

## Consequences

- Reproducible, toolchain-compatible strict TypeScript today.
- A future ADR will track migration to the native compiler once the lint
  and build ecosystem certifies it. This is an observation-vs-spec
  adaptation (spec says "current stable"; 7.x `latest` is current but not
  yet ecosystem-stable) and is recorded here per the spec's conflict rule.
