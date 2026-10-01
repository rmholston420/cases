# ADR-0027: The four missing operator scripts — dev, migrate, contracts, live smoke (G5)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: live proofs over
mocks — every one of these scripts is proven against the real stack, not a mock;
spec parity — each script exists because `package.json` already referenced it and
the spec names the capability).
**Related:** ADR-0004 (event journal + SQLite — `migrate` bookkeeping rides on it),
ADR-0006 (OpenAI-compatible llama.cpp adapter — the live smoke's real target),
ADR-0005 (AG-UI SSE transport — the smoke's stream/replay frames), ADR-0016
(orphan recovery + projection rebuild, proven on the running stack the smoke uses)

## Context

The root `package.json` already declared four scripts, each pointing at a file that
did not exist:

| npm script           | referenced file                 | status before                      |
| -------------------- | ------------------------------- | ---------------------------------- |
| `dev`                | `scripts/dev-server.ts`         | **missing**                        |
| `migrate`            | `scripts/migrate.ts`            | **missing**                        |
| `contracts:generate` | `scripts/generate-contracts.ts` | **missing**                        |
| `smoke:live`         | `evals/runners/live-smoke.ts`   | **missing** (`evals/` tree absent) |

So every one of those commands crashed on a cold checkout. The spec names the
capability behind each (§Port allocation: control plane + Vite dev server; §SQLite
design: `schema_migrations` + "migrations create a fresh database" + "verify
migration checksums"; DoD: "OpenAPI validates", "Schemas and generated files are
current"; §Live adapter tests + DoD: "Live model smoke test passes"). Three of the
four are spec **Required Agent Deliverables** (database migrations + checksums,
generated OpenAPI document, JSON Schemas, live llama.cpp smoke-test report).

The existing scripts (`allocate-ports.ts`, `verify-environment.ts`, `db-recover.ts`)
establish the house style these follow: `tsx`-run TypeScript, `process.exit(1)`
on failure, operator-readable console output, no test framework, and (for the
operational ones) a read-only `--check` mode for CI.

## Decision

Four scripts, one ADR — they form a single "operator surface" gap (G5) and share the
same style and the same "proven live, not mocked" bar.

### 1. `scripts/dev-server.ts` — `pnpm dev`

Spawns the two Slice 1 processes together and keeps them alive as one session:

- **api** — `node --import tsx apps/control-plane/src/start.ts` (Fastify shell,
  :8420, journal + inference + telemetry).
- **web** — `pnpm --filter cases-web run dev` (Vite, :8421, proxies `/api` +
  `/healthz` to :8420 so the browser never touches :8090 directly).

Both children's `stdout`/`stderr` are streamed to the terminal one line at a time,
prefixed `[api]` / `[web]` (a per-stream line buffer splits on `\n` so a partial
line never leaks a prefix into the middle of a line). **Ctrl-C / SIGTERM shuts both
down cleanly**: `SIGTERM` to each, a 5 s bounded grace wait, then `SIGKILL` of any
stragglers. **Crash propagation**: the first child to exit for any reason other than
our own shutdown ends the whole session (the other child is torn down, the exit code
is the crashing child's, or 1 if it exited by signal). Ports come from
`var/config/ports.json` (run `pnpm ports:allocate` on a fresh machine); the script
never moves ports after startup.

### 2. `scripts/migrate.ts` — `pnpm migrate`

The journal adapter applies its idempotent `CORE_SCHEMA` on open, but the spec
mandates the **operational bookkeeping layer** on top: a `schema_migrations`
table (`version, name, checksum, applied_at` — exactly the spec's L653–658 DDL) and
checksum verification. This script owns that:

- **`pnpm migrate`** — opens the database (applying `CORE_SCHEMA` idempotently),
  creates `schema_migrations`, computes a stable SHA-256 over the canonical DDL
  (whitespace-normalized, so trivial reformatting doesn't change the checksum while
  any real DDL edit does), and records `(1, "0001-core-schema", checksum, applied_at)`.
  Re-running is a no-op when the recorded checksum matches.
- **`pnpm migrate --check`** — a **pure read** (opens the DB `readOnly: true`, never
  creates or writes). Reports `ok (all migrations applied)` / `not migrated` /
  `drifted`; exit 0 only when applied **and** not drifted. This is the mode the
  `/readyz` "current migrations" probe and CI use.
- **Drift is a hard failure** — if a recorded checksum differs from the canonical
  schema, `--check` reports `drifted` and exits 1. CASES never auto-migrates a
  drifted schema (restore via `pnpm db:recover` or start fresh). `--json` emits the
  machine-readable report.

The DB path follows the control plane's config (`CASES_DATA_DIR` override, default
`var/data` → `var/data/cases-journal.sqlite`).

### 3. `scripts/generate-contracts.ts` — `pnpm contracts:generate`

Produces the spec's "Generated OpenAPI document" + "JSON Schemas" deliverables under
`packages/contracts/generated/`, with a SHA-256 **manifest** for the "Schemas and
generated files are current" DoD line:

- Serializes the hand-authored `CASES_OPENAPI` (exported from `openapi.ts`) to
  `generated/openapi.json`.
- Copies the six hand-authored JSON Schemas from `packages/contracts/schemas/` into
  `generated/schemas/` (the runtime still reads the originals; `generated/` is the
  audited, checksummed snapshot the DoD names).
- Writes `generated/manifest.json`: `{ openapiVersion, apiVersion, files:
[{ path, sha256 }] }` — a deterministic (path-sorted) digest of every generated
  file.
- **`--check`** — recomputes and compares against the committed files; exit 0 when
  current, exit 1 listing any that drifted/are missing. CI runs `--check`; `pnpm
contracts:generate` writes.

### 4. `evals/runners/live-smoke.ts` — `pnpm smoke:live` (new `evals/` tree)

The only check the unit/integration suites **cannot** do: a real run against a real
llama.cpp server over the network. Per spec §Live adapter tests it (a) discovers the
model, (b) sends a short deterministic prompt, (c) confirms valid streaming +
terminal behavior, and (d) records timing **without** asserting a fragile speed
threshold. Four checks, run in order, each recorded with a `PASS`/`FAIL` + detail +
duration:

1. **control-plane healthz** — `GET /healthz` → 200 (liveness).
2. **llm /models** — `GET <llm>/models` → 200, model reachable (a configured model-id
   not in the list is a warning, not a fail — the server default is used).
3. **live run over SSE** — `POST /api/v1/runs` (202) then a raw-TCP SSE read of
   `GET /api/v1/runs/:id/events` to a terminal frame: `RUN_FINISHED` with
   `TEXT_MESSAGE_CONTENT` deltas is a pass; `RUN_ERROR` or timeout is a fail. Real
   tokens from the real model.
4. **journal replay** — a fresh `GET .../events` replays the full stored event list
   from the durable journal (the run is terminal, so it ends immediately) and
   reconstructs the same text.

Config via env: `CASES_BASE_URL` (default `http://127.0.0.1:8420`),
`CASES_LLM_BASE_URL` (default `http://127.0.0.1:8090`), `CASES_SMOKE_TIMEOUT_MS`
(default 300000), `CASES_SMOKE_MODEL`. Exit 0 when every check passes, 1 otherwise;
a compact summary (pass/fail counts + a digest of the results) is printed for the
spec's "live llama.cpp smoke-test report" deliverable.

Because it legitimately writes a report to stdout, `evals/runners/**` was added to
the eslint `no-console: off` entrypoint block (alongside `scripts/**`), and
`evals/runners` was added to `tsconfig.scripts.json` so the root `pnpm typecheck`
gate covers it (it was previously type-checked by no tsconfig).

## Alternatives considered

- **Put each script's logic in a test file instead.** Rejected — the spec names these
  as named npm scripts and Required Agent Deliverables, and a test framework is the
  wrong tool for an operator entrypoint that must `process.exit` with a meaningful
  code. The house style (existing `scripts/*`) already does exactly this.
- **Have `migrate.ts` re-implement the schema DDL.** Rejected — the DDL already lives
  in the journal package (`CORE_SCHEMA`); re-typing it would drift. `CORE_SCHEMA` is
  now exported from `@cases/event-journal` and is the single source of truth; the
  script only adds the bookkeeping table + checksum.
- **Have `contracts:generate` _derive_ the schemas from the OpenAPI doc.** Rejected —
  the six schemas are hand-authored contract sources (they validate the runtime);
  deriving them from the doc would invert authority and they are not currently
  `$ref`s of the OpenAPI doc. The generator's job is to snapshot + checksum what the
  runtime actually ships, not to be the source.
- **Gate `migrate --check` behind creating the DB.** Rejected — `--check` is a CI /
  `/readyz` probe and must be a **pure read** (it must never create or write a
  database on a probe path). It opens `readOnly: true` and reports `not migrated`
  (exit 1) when the file is absent.

## Consequences

- All four `package.json` references now resolve; `pnpm dev`, `pnpm migrate`,
  `pnpm contracts:generate`, `pnpm smoke:live` run on a cold checkout.
- `CORE_SCHEMA` is a public export of `@cases/event-journal` (new export; no
  behavior change — it was already the DDL the journal applies on open).
- `packages/contracts/generated/` + `manifest.json` are committed (they are a spec
  deliverable, not runtime state); the runtime still reads
  `packages/contracts/schemas/` + `openapi.ts` (the source of truth), so generation
  is an audit/reproducibility snapshot, not a build dependency.
- The root `pnpm typecheck` now covers `evals/runners`; eslint no-flags the smoke
  runner's operator output.
- **Live proof (real process, real journal, real LLM):**
  - `pnpm migrate` applied v1 to `var/data/cases-journal.sqlite`
    (checksum `efa05361e9a1ee52…`); a second `--check` re-read the same checksum
    (idempotent); `--check` against an **empty** dir reported `not migrated`, exit 1,
    and **created nothing**; a **tampered** recorded checksum reported `drifted`,
    exit 1.
  - `pnpm contracts:generate` wrote 8 files (openapi 3.1.1, api 0.1.0); `--check`
    reported `current (7 files)`; `manifest.json` parsed with 7 `sha256` entries.
  - `pnpm smoke:live` against the running stack: `PASS healthz`, `PASS llm /models`
    (1 model: qwen3.8-27b-code), `PASS POST /runs` (run …running), `PASS SSE run
stream` (`RUN_FINISHED`, real content `"pong"`), `PASS journal replay` (7 frames
    replayed, text reconstructed) — **5/5 PASS, exit 0**.
  - `pnpm dev` (run with the stack already holding :8420/:8421): spawned both
    children, `[web]`-prefixed streaming, the web child hit EADDRINUSE → crash
    detection fired → clean `SIGTERM` teardown of the api child → exit code 1
    propagated. Non-destructive proof of the orchestrator's spawn/stream/teardown/exit
    paths.
- Gate green: 206 tests / 32 files pass, depcruise 0 violations (69 modules),
  eslint 0, `pnpm typecheck` clean (now incl. `evals/runners` + `CORE_SCHEMA` export).
