# ADR-0004: Event journal and SQLite

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The specification requires an append-only event journal as the single source
of truth for system state, backed by SQLite, with migrations managed in
version control. Long-term memory is explicitly out of scope for Slices
0–1 — the journal is an _event log_, not a semantic memory store.

## Decision

- The journal is a table `events(id TEXT PK, aggregate_id TEXT, slice TEXT,
event_type TEXT, payload TEXT, causation_id TEXT, correlation_id TEXT,
created_at TEXT, seq INTEGER)` inside a single SQLite file under
  `var/state/` (never committed).
- WAL mode, `busy_timeout`, foreign keys on, single writer connection per
  process. Reads may use separate connections.
- Every state mutation inside a slice goes through the journal: the
  application layer emits a domain event, the journal adapter appends it,
  and projections are rebuilt by replaying the journal at startup.
- Migrations are numbered SQL files under
  `apps/control-plane/migrations/`, applied in order by a migration runner
  that records applied versions in a `schema_migrations` table. The runner
  is idempotent and refuses to run on a schema it did not create.
- Event IDs are UUIDv7 (time-ordered) via the `uuidv7` package; `seq` is a
  monotonically increasing integer assigned under a transaction.
- Journal payload validation: every event type has a JSON Schema
  (2020-12) in `packages/contracts`; the journal adapter validates on
  append and rejects malformed events.

## Consequences

- "Do not persist raw model reasoning" is enforced structurally: event
  payloads are schema-validated, and the schema for any event that carries
  LLM-derived data stores the _decision_ (structured), not the raw chain.
  A unit test asserts that no schema in the contracts package contains a
  free-text "reasoning" field without a bounded/summarized shape.
- Recovery = replay. There are no in-memory-only state machines.
