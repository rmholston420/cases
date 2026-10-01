# CASES Slice 1 — Dependency Audit + SBOM

**Generated:** 2026-10-01
**Audit:** `pnpm audit --prod` (root package.json `audit:deps`)
**SBOM:** `docs/reports/sbom.cyclonedx.json` — CycloneDX 1.7, generated with
`@cyclonedx/cdxgen -t pnpm` from the committed `pnpm-lock.yaml`

---

## Audit result

```
$ pnpm audit --prod

No known vulnerabilities found
```

**0 vulnerabilities** across production dependencies. The audit runs over the
committed lockfile, so the result is reproducible from a fresh checkout. It is
wired into the extended gate:

```sh
pnpm audit:deps        # standalone
pnpm check:all         # pnpm check && pnpm audit --prod && pnpm test:e2e
```

> Note: `check:all` (not `check`) is the variant that includes the dependency
> audit + Playwright E2E. The canonical `pnpm check` is the fast per-commit
> gate; `check:all` is the heavier release-grade gate.

---

## SBOM

A CycloneDX 1.7 Software Bill of Materials is committed at
[`docs/reports/sbom.cyclonedx.json`](./sbom.cyclonedx.json).

| Field             | Value                                           |
| ----------------- | ----------------------------------------------- |
| Format            | CycloneDX `1.7`                                 |
| BOM serial        | `urn:uuid:e71ad36e-55e8-485d-a994-57fcca171c95` |
| Subject component | `pkg:npm/cases@0.1.0`                           |
| Components        | **405** (full transitive closure, dev + prod)   |
| Source of truth   | the committed `pnpm-lock.yaml` (reproducible)   |

The SBOM captures the complete resolved dependency graph with exact versions,
provenance (`purl`), and CycloneDX component relationships — the artifact a
supply-chain scanner or SBOM-consuming platform would ingest.

### Regenerating

```sh
# From the committed lockfile (deterministic for a given lockfile):
npx --yes @cyclonedx/cdxgen -t pnpm --output-file docs/reports/sbom.cyclonedx.json
git add docs/reports/sbom.cyclonedx.json
```

> The committed SBOM is regenerated when dependencies change. Wiring it into
> the CI gate (fail on SBOM staleness or on a new known-vuln) is a Slice 2
> item — see [Slice 2 recommendations](./slice-2-recommendations.md).

### Scanner environment note

During generation, cdxgen's _secure-mode environment audit_ reported **8 LOW**
"credential-like environment variables present in the scan environment"
(e.g. shell session/API-key env vars on the host). These are a property of the
_machine that ran the scan_, not of the repository — none of them are in the
repo, the lockfile, or the SBOM. Recorded here for transparency; no action on
the repo is required. (For CI, run SBOM generation with a minimal,
secret-free environment.)

---

## What's pinned and why it's trustworthy

- **Lockfile committed** (DoD Engineering #3): `pnpm-lock.yaml` is tracked, so
  `pnpm install` on a fresh checkout resolves the exact versions the audit and
  SBOM describe — no drift.
- **Version ranges exact** for all direct devDependencies (e.g.
  `typescript@5.9.3`, `vitest@5.0.3`, `eslint@10.11.0`), minimizing accidental
  upgrades.
- **`engines`** pinned to `node >=24.21.0 <25`, `pnpm >=12.8.1`;
  **`packageManager`** pinned to `pnpm@12.8.1`.
