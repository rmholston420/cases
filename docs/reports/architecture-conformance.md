# CASES Slice 1 — Architecture Conformance Report

**Generated:** 2026-10-01
**Enforcement:** `dependency-cruiser` (`pnpm --filter cases-control-plane test:architecture`)
**Config:** `apps/control-plane/.dependency-cruiser.cjs`

The control plane is a **modular monolith** with strict layering: slices own
their `domain` / `application` / `ports`, and the domain+application layers must
never reach for a framework or an observability package — those are resolved at
the composition root and injected in. The dependency graph is machine-checked on
every gate run (`pnpm check` → `test:architecture`), so conformance is a
pass/fail build leg, not a manual review.

---

## Result

```
$ depcruise --config .dependency-cruiser.cjs src

✔ no dependency violations found (69 modules, 92 dependencies cruised)
```

**0 violations** across 69 modules / 92 dependencies. This is the same result
the full `pnpm check` gate produces, so a conformance regression fails the
build before it can ship.

---

## What the rules enforce

| Rule class            | What it forbids                                                                                                                     | Why it matters                                                                                                                                                                  |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core-no-framework`   | A slice's `domain`, `application`, or `ports` importing `@cases/observability` or any `FRAMEWORK` package (e.g. `@opentelemetry/*`) | Keeps the business core free of observability/infra concerns — the core stays testable and portable, telemetry is a composition-time cross-cutting concern (ADR-0021/0024/0025) |
| Layer direction       | Lower layers importing higher layers (`domain` → `application`, `application` → `domain` upward)                                    | Preserves the hexagonal shape: dependencies point inward to the domain                                                                                                          |
| Slice isolation       | One slice reaching into another slice's internal modules (vs. going through `ports`/contracts)                                      | Slices compose through explicit contracts, not implicit coupling                                                                                                                |
| Framework containment | `FRAMEWORK` packages imported anywhere except `adapters/` and `bootstrap/`                                                          | Infrastructure is an edge concern, not a core concern                                                                                                                           |

The instrument/auditor composition detail is load-bearing here: OTel
instruments are created **after** `observability.start()` (composition order),
and the audit-lane telemetry is applied via a composition-layer decorator
(ADR-0025) precisely _because_ the pure `RunAuditor` may not import the
observability port. Depcruise is what makes that constraint a hard error rather
than a convention.

---

## How to run

```sh
# The control-plane leg (what pnpm check invokes):
pnpm --filter cases-control-plane test:architecture

# From the repo root as part of the full gate:
pnpm check          # ... && pnpm test:architecture && ...
```

A violation prints each offending `from → to` edge with the rule name and a
non-zero exit, failing the gate.

---

## Scope note

Depcruise enforces the control plane's internal layering (the `src/` tree). The
`@cases/*` workspace packages (contracts, event-journal, constitution,
configuration) are **source-consumed** — imported from `.ts` source, no build
step (ADR-0029) — and their public surfaces are pinned separately by the
contract suite (`pnpm test:contract`) and the JSON-Schema/OpenAPI generation
check (`pnpm contracts:generate --check`). Architecture conformance and
contract conformance are two independent, independently-enforced gates.
