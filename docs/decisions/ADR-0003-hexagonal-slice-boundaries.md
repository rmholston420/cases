# ADR-0003: Hexagonal slice boundaries

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The specification mandates "hexagonal dependencies inside each vertical
slice" and "do not place framework logic in the domain or application
layer."

## Decision

Every vertical slice under `apps/control-plane/src/slices/<name>/` follows
the port/adapter layout:

```
slices/<name>/
  domain/        # pure TypeScript; no framework, no I/O, no Node builtins
  application/   # use cases; depends on domain + port interfaces only
  ports/         # driver & driven port interfaces (dependency inversion)
  adapters/      # driver (HTTP/SSE) & driven (db/llm) implementations
  index.ts       # slice public API
```

Enforced by dependency-cruiser rules:

- `domain` may import nothing outside the slice's `domain/`.
- `application` may import only `domain/` and `ports/`.
- `adapters` may import framework packages; `domain`/`application` may not.
- Only `bootstrap/` may import concrete adapter classes.
- Slices may depend on each other only through a declared `ports/`
  contract, never by reaching into another slice's `adapters/`.

## Consequences

- Framework (Fastify, OTel, pino, better-sqlite3) appears only in
  `adapters/` and `bootstrap/`.
- Domain rules are testable without Node I/O (pure unit tests, no mocks
  of business logic).
- The architecture check (`pnpm check:architecture`) is a CI gate: a
  boundary violation fails the build.
