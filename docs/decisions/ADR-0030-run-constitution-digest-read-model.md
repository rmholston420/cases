# ADR-0030: Surface the governing constitution version + digest on the run read model

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation + optimal-choice selection, per the user's
"make the optimal choice"), Lama (live tests over mocks; `pnpm check` must pass
end-to-end).
**Related:** ADR-0029 (source-monolith build/run). Closes DoD Governance 1
("Every run records constitution version and digest") — the final non-build G9
sub-item alongside Reliability 5 (`e90637b`).

## Context

DoD **Governance 1** requires that _every run records its governing constitution
version and digest._ The prior audit marked it **PARTIAL** on the grounds that
`policyVersion` was recorded on every run but the constitution **digest** was not
visible on the run.

Investigating the actual data flow showed the PARTIAL to be a **read-model gap,
not a data gap** — the information was already captured and already durable:

1. **The `Run` aggregate carries both fields.** `run.ts:73-75` declares
   `constitutionVersion: string` and `constitutionDigest: \`sha256:${string}\``on the aggregate, and`run.ts:199-200` populates them from the policy at
   construction.
2. **They are already journaled.** `requestedEvent(run)` (`run.ts:211`) writes
   both into the `run.requested` mandate (`run.ts:230-231`) — the canonical
   durable record for the run.
3. **The digest is already durable in the journal.** The `events` table stores
   that `run.requested` event's `data` payload verbatim. The `runs` _summary_
   table (`id, status, prompt_preview, model_id, policy_version, created_at,
last_sequence`) never carried constitution columns — and that is fine, because
   the digest is an event-stream fact, not a summary-column fact.
4. **The only defect: the read model dropped it.** `RunRecord`
   (`run-orchestrator.ts`) and its two producers — the live `toRecord()` and the
   restore `rebuildProjections()` (`run-projection.ts`) — omitted the two fields,
   so `GET /runs` and `GET /runs/:id` never returned them despite the data being
   present end to end.

Two constraints shaped the fix:

- **The journal `runs` table is checksum-pinned** (`scripts/migrate.ts` v1 over
  `CORE_SCHEMA`; any drift throws "CASES never auto-migrates a drifted schema"
  on the live DB). Adding columns would force a migration of every live journal —
  disproportionate for a fact already durable on the event stream.
- **Additive + backward-compatible.** Old durable journals contain `run.requested`
  mandates that predate the field (no `constitutionVersion`/`constitutionDigest`).
  The read model must restore those to `null`, not throw or invent a value — the
  same convention the codebase already uses for `threadId`/`queuePosition` on the
  restore path (both `null`, "never journaled").

## Decision

Surface `constitutionVersion` + `constitutionDigest` on the **run read model only**,
populated from the two existing durable sources. No journal schema change; no
event-stream format change.

1. **`RunRecord`** gains two **nullable** fields (run-orchestrator.ts):

   ```ts
   readonly constitutionVersion: string | null;
   readonly constitutionDigest: string | null;
   ```

2. **Live path** — `toRecord(run)` reads them from the `Run` aggregate (always
   present on a live run).

3. **Restore path** — `rebuildProjections()` reads them from the `run.requested`
   mandate already in the journal, with a `typeof … === "string"` guard that
   yields `null` for lanes journaled before the field existed (backward-compat).

4. **Contract (additive)** — `run-response.schema.json` (source) + the OpenAPI
   `Run` component both add the two fields to `required` + `properties`,
   `type: ["string", "null"]`. The OpenAPI contract test pins only the Run `status`
   enum and CreateRunRequest mirroring (not the exact Run-response property set),
   so additive fields are contract-safe; `pnpm contracts:generate` regenerates
   `generated/` (the artifact is then prettier-formatted per the generate→format
   convention).

5. **Web mirror** — `apps/web/src/lib/api.ts` `RunRecord` mirror gains the same two
   nullable fields, keeping the client type in step with the OpenAPI schema.

## Live proof (no fetch mocks)

- **Restore path (unit + real SQLite):** `run-projection.test.ts` (12) and
  `projection-rebuild-sqlite.test.ts` (2) now carry a `run.requested` mandate with
  real `constitutionVersion`/`constitutionDigest`, and the full-shape `toEqual`
  asserts the restored `RunRecord` carries them. A new unit test restores a
  **legacy** mandate (no field) and asserts both restore to `null` — the
  backward-compat invariant.
- **Live path (integration, real HTTP):** `run-endpoints.test.ts` gains a test that
  boots the full production app (real Fastify, real constitution loader path via a
  stub `PolicyPort` with **known** values `7.7.7` / `sha256:cd…`) on a loopback
  port, issues a real `POST /runs`, and asserts the constitution fields appear on
  the run record both in the 202 response and on a subsequent `GET /runs/:id`.
- **Gate:** `pnpm check` exit 0 (format:check, lint, typecheck, unit, contract,
  integration 18 files / 77 tests, depcruise 0, build).

## Consequences

- **Positive:** DoD Governance 1 → PASS. The run's governing constitution is now
  auditable from the API — an operator can answer "under which constitution (and
  exact digest) did run X run" without replaying the journal. Restore is faithful:
  a restarted control plane re-surfaces the same values from the durable event
  stream.
- **Neutral / accepted:** the two fields are nullable in the contract because
  durable legacy lanes predate them. New runs always carry concrete values; the
  `null` is only observable on pre-field journals, matching the existing
  `threadId`/`queuePosition` convention.
- **Rejected alternative:** adding `constitution_version`/`constitution_digest`
  columns to the journal `runs` table. Rejected — the digest is already durable on
  the event stream (the `run.requested` payload), the `runs` table is checksum-
  pinned (a migration would touch every live journal), and a read-model field is
  strictly the smaller, safer change. The `runs` table remains a lifecycle summary;
  the digest stays a fact of the event stream it was always written into.
