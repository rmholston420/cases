export type { DomainEvent, DomainEventInput, EventTypeId } from "./envelope.js";
export { ALL_EVENT_TYPES } from "./envelope.js";
export type { EventJournalPort, StoredEvent } from "./port.js";
export {
  JournalError,
  JournalIntegrityError,
  SequenceMismatchError,
} from "./port.js";
export { InMemoryJournal } from "./in-memory.js";
export type { InMemoryJournalOptions } from "./in-memory.js";
export { SqliteEventJournal } from "./sqlite.js";
export type { SqliteJournalOptions } from "./sqlite.js";
/** The idempotent core schema DDL (runs / events / idempotency_keys + indexes).
 * Exported so the operational `migrate` script can bookkeep it in
 * schema_migrations with a stable checksum (spec §SQLite design: explicit
 * migrations with version, name, checksum, applied_at) without re-typing it. */
export { CORE_SCHEMA } from "./sqlite.js";
export { canonicalJson, computeEventHash, GENESIS_HASH, sha256Hex } from "./hash-chain.js";
