/**
 * SQLite event journal adapter (spec §SQLite design).
 *
 * - WAL mode, foreign keys on, busy_timeout 5000 ms, synchronous=NORMAL.
 * - Append is transactional: first append for a run creates the run row
 *   (status requested), then the event row with journal-assigned sequence
 *   and hash-chain fields.
 * - appendExpected: optimistic concurrency; a stale
 *   expectedPreviousSequence throws SequenceMismatchError, nothing written.
 * - appendIdempotent: keyed by (runId, key) in idempotency_keys; a retry
 *   returns the original event with alreadyApplied=true.
 * - verifyChain: replays the stored chain from genesis and re-hashes every
 *   stored envelope; throws JournalIntegrityError at the first break.
 */
import { DatabaseSync } from "node:sqlite";
import type { DomainEventInput } from "./envelope.js";
import type { EventJournalPort, StoredEvent } from "./port.js";
import { JournalIntegrityError, SequenceMismatchError } from "./port.js";
import { GENESIS_HASH, canonicalJson, computeEventHash } from "./hash-chain.js";

export interface SqliteJournalOptions {
  /** Database file path (":memory:" supported for tests). */
  readonly file: string;
  /** Injectable ID source (deterministic in tests). */
  newId?: () => string;
  /** Injectable clock (tests pin times). */
  now?: () => string;
}

export const CORE_SCHEMA = /* sql */ `
CREATE TABLE IF NOT EXISTS runs (
    id                  TEXT PRIMARY KEY,
    status              TEXT NOT NULL,
    prompt_preview      TEXT NOT NULL,
    model_id            TEXT NOT NULL,
    policy_version      TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    started_at          TEXT,
    ended_at            TEXT,
    terminal_reason     TEXT,
    last_sequence       INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
    run_id              TEXT NOT NULL,
    sequence            INTEGER NOT NULL,
    event_id            TEXT NOT NULL UNIQUE,
    specversion         TEXT NOT NULL,
    event_type          TEXT NOT NULL,
    subject             TEXT NOT NULL,
    event_time          TEXT NOT NULL,
    dataschema          TEXT NOT NULL,
    correlation_id      TEXT NOT NULL,
    causation_id        TEXT,
    traceparent         TEXT,
    policy_version      TEXT NOT NULL,
    data_json           TEXT NOT NULL,
    previous_hash       TEXT NOT NULL,
    event_hash          TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence),
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    run_id              TEXT NOT NULL,
    key                 TEXT NOT NULL,
    sequence            INTEGER NOT NULL,
    created_at          TEXT NOT NULL,
    PRIMARY KEY (run_id, key),
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE INDEX IF NOT EXISTS events_by_type_time ON events(event_type, event_time);
CREATE INDEX IF NOT EXISTS runs_by_created_at ON runs(created_at DESC);
`;

interface EventRow {
  run_id: string;
  sequence: number;
  event_id: string;
  specversion: string;
  event_type: string;
  subject: string;
  event_time: string;
  dataschema: string;
  correlation_id: string;
  causation_id: string | null;
  traceparent: string | null;
  policy_version: string;
  data_json: string;
  previous_hash: string;
  event_hash: string;
  created_at: string;
}

export class SqliteEventJournal implements EventJournalPort {
  private readonly db: DatabaseSync;
  private readonly newId: () => string;
  private readonly now: () => string;
  private closed = false;

  constructor(options: SqliteJournalOptions) {
    this.db = new DatabaseSync(options.file);
    this.newId = options.newId ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date().toISOString());
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(CORE_SCHEMA);
  }

  private ensureOpen(): void {
    if (this.closed) throw new Error("journal is closed");
  }

  async append<T>(input: DomainEventInput<T>): Promise<StoredEvent<T>> {
    this.ensureOpen();
    const actual = this.currentSequence(input.runId);
    return this.writeEvent(input, actual);
  }

  async appendExpected<T>(
    input: DomainEventInput<T>,
    expectedPreviousSequence: number
  ): Promise<StoredEvent<T>> {
    this.ensureOpen();
    const actual = this.currentSequence(input.runId);
    if (actual !== expectedPreviousSequence) {
      throw new SequenceMismatchError(input.runId, expectedPreviousSequence, actual);
    }
    return this.writeEvent(input, actual);
  }

  async read(runId: string, afterSequence = 0): Promise<StoredEvent[]> {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM events WHERE run_id = ? AND sequence > ? ORDER BY sequence ASC")
      .all(runId, afterSequence) as unknown as EventRow[];
    return rows.map((row) => this.rowToStoredEvent(row));
  }

  async lastSequence(runId: string): Promise<number> {
    this.ensureOpen();
    return this.currentSequence(runId);
  }

  async listRuns(): Promise<string[]> {
    this.ensureOpen();
    return this.listRunsSync();
  }

  async hasIdempotencyKey(runId: string, key: string): Promise<boolean> {
    this.ensureOpen();
    const row = this.db
      .prepare("SELECT 1 AS one FROM idempotency_keys WHERE run_id = ? AND key = ?")
      .get(runId, key);
    return row !== undefined;
  }

  async appendIdempotent<T>(
    input: DomainEventInput<T> & { idempotencyKey: string }
  ): Promise<{ event: StoredEvent<T>; alreadyApplied: boolean }> {
    this.ensureOpen();
    const existing = this.db
      .prepare("SELECT sequence FROM idempotency_keys WHERE run_id = ? AND key = ?")
      .get(input.runId, input.idempotencyKey) as { sequence: number } | undefined;
    if (existing !== undefined) {
      const event = (await this.read(input.runId, existing.sequence - 1)).find(
        (e) => e.sequence === existing.sequence
      );
      if (event === undefined) {
        throw new JournalIntegrityError(
          `idempotency key for run ${input.runId} points at missing sequence ${existing.sequence}`
        );
      }
      return { event: event as StoredEvent<T>, alreadyApplied: true };
    }
    const { idempotencyKey: _key, ...withoutKey } = input;
    const actual = this.currentSequence(input.runId);
    const event = this.writeEvent(withoutKey, actual);
    this.db
      .prepare(
        "INSERT INTO idempotency_keys (run_id, key, sequence, created_at) VALUES (?, ?, ?, ?)"
      )
      .run(input.runId, input.idempotencyKey, event.sequence, this.now());
    return { event, alreadyApplied: false };
  }

  /**
   * Replay and re-hash the chain from genesis. Returns the final hash on
   * success; throws JournalIntegrityError identifying the first corrupting
   * sequence on any break (previous_hash link or recomputed hash).
   */
  verifyChain(runId: string): string {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT * FROM events WHERE run_id = ? ORDER BY sequence ASC")
      .all(runId) as unknown as EventRow[];
    let expectedPrev = GENESIS_HASH;
    let last = GENESIS_HASH;
    for (const row of rows) {
      if (row.previous_hash !== expectedPrev) {
        throw new JournalIntegrityError(
          `hash chain broken at run ${runId} sequence ${row.sequence}: previous_hash mismatch`
        );
      }
      const recomputed = computeEventHash(row.previous_hash, this.rowToEnvelope(row));
      if (recomputed !== row.event_hash) {
        throw new JournalIntegrityError(
          `hash chain broken at run ${runId} sequence ${row.sequence}: event_hash mismatch`
        );
      }
      last = row.event_hash;
      expectedPrev = last;
    }
    return last;
  }

  /**
   * Integrity sweep across the WHOLE journal (Reliability 7): verifyChain
   * for every run, collecting per-run failures instead of stopping at the
   * first. Returns one outcome per run; empty list = empty journal. Used by
   * `pnpm db:recover --check` and the recovery script's restore gate.
   */
  verifyAllChains(): Array<{ runId: string; ok: boolean; error?: string }> {
    this.ensureOpen();
    return this.listRunsSync().map((runId) => {
      try {
        this.verifyChain(runId);
        return { runId, ok: true };
      } catch (err) {
        return {
          runId,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    });
  }

  private listRunsSync(): string[] {
    const rows = this.db
      .prepare(
        "SELECT run_id, MIN(created_at) AS first_created FROM events GROUP BY run_id ORDER BY first_created ASC, run_id ASC"
      )
      .all() as unknown as { run_id: string; first_created: string }[];
    return rows.map((r) => r.run_id);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  /**
   * Online backup: `VACUUM INTO` a full, self-consistent copy of this
   * database to `targetFile` (Reliability 7, ADR-0017). The source stays
   * open and writable; the copy is a point-in-time snapshot that opens
   * standalone (WAL included). The target file must not exist — SQLite
   * refuses to overwrite, which keeps accidental clobbers of a live
   * journal or backup loud.
   */
  backup(targetFile: string): void {
    this.ensureOpen();
    // VACUUM INTO takes a literal string expression, not a bind parameter.
    const literal = `'${targetFile.replace(/'/g, "''")}'`;
    this.db.exec(`VACUUM INTO ${literal};`);
  }

  /** Update a run's lifecycle columns (used by the run aggregate adapter). */
  updateRun(
    runId: string,
    fields: {
      status?: string;
      startedAt?: string | null;
      endedAt?: string | null;
      terminalReason?: string | null;
    }
  ): void {
    this.ensureOpen();
    const sets: string[] = [];
    const values: (string | null)[] = [];
    if (fields.status !== undefined) {
      sets.push("status = ?");
      values.push(fields.status);
    }
    if (fields.startedAt !== undefined) {
      sets.push("started_at = ?");
      values.push(fields.startedAt);
    }
    if (fields.endedAt !== undefined) {
      sets.push("ended_at = ?");
      values.push(fields.endedAt);
    }
    if (fields.terminalReason !== undefined) {
      sets.push("terminal_reason = ?");
      values.push(fields.terminalReason);
    }
    if (sets.length === 0) return;
    values.push(runId);
    this.db.prepare(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...values);
  }

  /** Read run lifecycle row (unknown runs -> undefined). */
  readRun(runId: string):
    | {
        id: string;
        status: string;
        createdAt: string;
        startedAt: string | null;
        endedAt: string | null;
        terminalReason: string | null;
        lastSequence: number;
      }
    | undefined {
    this.ensureOpen();
    const row = this.db
      .prepare(
        "SELECT id, status, created_at, started_at, ended_at, terminal_reason, last_sequence FROM runs WHERE id = ?"
      )
      .get(runId) as
      | {
          id: string;
          status: string;
          created_at: string;
          started_at: string | null;
          ended_at: string | null;
          terminal_reason: string | null;
          last_sequence: number;
        }
      | undefined;
    if (row === undefined) return undefined;
    return {
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      terminalReason: row.terminal_reason,
      lastSequence: row.last_sequence
    };
  }

  private currentSequence(runId: string): number {
    const row = this.db.prepare("SELECT last_sequence FROM runs WHERE id = ?").get(runId) as
      { last_sequence: number } | undefined;
    return row?.last_sequence ?? 0;
  }

  private writeEvent<T>(input: DomainEventInput<T>, previousSequence: number): StoredEvent<T> {
    const sequence = previousSequence + 1;
    const previousHash =
      previousSequence === 0
        ? GENESIS_HASH
        : (() => {
            const row = this.db
              .prepare("SELECT event_hash FROM events WHERE run_id = ? AND sequence = ?")
              .get(input.runId, previousSequence) as { event_hash: string } | undefined;
            if (row === undefined) {
              throw new JournalIntegrityError(
                `run ${input.runId} claims sequence ${previousSequence} but row is missing`
              );
            }
            return row.event_hash;
          })();

    const envelope = this.inputToEnvelope(input, sequence);
    const eventHash = computeEventHash(previousHash, envelope);
    const created = this.now();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db.prepare("SELECT 1 AS one FROM runs WHERE id = ?").get(input.runId);
      if (exists === undefined) {
        this.db
          .prepare(
            "INSERT INTO runs (id, status, prompt_preview, model_id, policy_version, created_at, last_sequence) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?)"
          )
          .run(input.runId, "requested", "", "", input.policyVersion, created, 0);
      }
      this.db
        .prepare(
          `INSERT INTO events (
             run_id, sequence, event_id, specversion, event_type, subject, event_time,
             dataschema, correlation_id, causation_id, traceparent, policy_version,
             data_json, previous_hash, event_hash, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.runId,
          sequence,
          input.id,
          "1.0",
          input.type,
          input.subject,
          input.time,
          input.dataschema,
          input.correlationId,
          input.causationId ?? null,
          input.traceparent ?? null,
          input.policyVersion,
          canonicalJson(input.data),
          previousHash,
          eventHash,
          created
        );
      this.db
        .prepare(
          `UPDATE runs SET
             last_sequence = ?,
             status = CASE ?
               WHEN 'cases.run.admitted.v1' THEN 'admitted'
               WHEN 'cases.run.started.v1' THEN 'running'
               WHEN 'cases.run.cancellation-requested.v1' THEN status
               WHEN 'cases.run.cancelled.v1' THEN 'cancelled'
               WHEN 'cases.run.completed.v1' THEN 'completed'
               WHEN 'cases.run.failed.v1' THEN 'failed'
               ELSE status
             END,
             started_at = COALESCE(started_at, CASE WHEN ? = 'cases.run.started.v1' THEN ? END),
             ended_at = CASE WHEN ? IN ('cases.run.cancelled.v1', 'cases.run.completed.v1', 'cases.run.failed.v1') THEN ? ELSE ended_at END,
             terminal_reason = CASE ?
               WHEN 'cases.run.cancelled.v1' THEN 'cancelled'
               WHEN 'cases.run.completed.v1' THEN 'completed'
               WHEN 'cases.run.failed.v1' THEN 'failed'
               ELSE terminal_reason
             END
           WHERE id = ?`
        )
        .run(
          sequence,
          input.type,
          input.type,
          input.time,
          input.type,
          input.time,
          input.type,
          input.runId
        );
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return {
      specversion: "1.0",
      id: input.id,
      source: "urn:cases:control-plane",
      type: input.type,
      subject: input.subject,
      time: input.time,
      datacontenttype: "application/json",
      dataschema: input.dataschema,
      runId: input.runId,
      sequence,
      correlationId: input.correlationId,
      ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
      ...(input.traceparent !== undefined ? { traceparent: input.traceparent } : {}),
      policyVersion: input.policyVersion,
      data: input.data,
      previousHash,
      eventHash
    } as StoredEvent<T>;
  }

  private inputToEnvelope<T>(
    input: DomainEventInput<T>,
    sequence: number
  ): Record<string, unknown> {
    const envelope: Record<string, unknown> = {
      specversion: "1.0",
      id: input.id,
      source: "urn:cases:control-plane",
      type: input.type,
      subject: input.subject,
      time: input.time,
      datacontenttype: "application/json",
      dataschema: input.dataschema,
      runId: input.runId,
      sequence,
      correlationId: input.correlationId,
      policyVersion: input.policyVersion,
      data: input.data
    };
    if (input.causationId !== undefined) envelope["causationId"] = input.causationId;
    if (input.traceparent !== undefined) envelope["traceparent"] = input.traceparent;
    // previousHash is a SIBLING of the hashed envelope, not part of it
    // (spec: H(previousHash, envelope)). It is stored in its own column and
    // linked via the previous event's event_hash. Including it here would
    // make the write's hash differ from the auditor's recomputation (which
    // strips previousHash) — every run would then audit as hash-chain-break.
    return envelope;
  }

  private rowToEnvelope(row: EventRow): Record<string, unknown> {
    const envelope: Record<string, unknown> = {
      specversion: row.specversion,
      id: row.event_id,
      source: "urn:cases:control-plane",
      type: row.event_type,
      subject: row.subject,
      time: row.event_time,
      datacontenttype: "application/json",
      dataschema: row.dataschema,
      runId: row.run_id,
      sequence: row.sequence,
      correlationId: row.correlation_id,
      policyVersion: row.policy_version,
      data: JSON.parse(row.data_json) as unknown
    };
    if (row.causation_id !== null) envelope["causationId"] = row.causation_id;
    if (row.traceparent !== null) envelope["traceparent"] = row.traceparent;
    // previousHash is a SIBLING of the hashed envelope (see inputToEnvelope):
    // it lives in its own column and is never part of the hash input, so the
    // recomputation here matches both the write path and the auditor.
    return envelope;
  }

  private rowToStoredEvent(row: EventRow): StoredEvent {
    const base = this.rowToEnvelope(row);
    const { previousHash: _prev, ...envelope } = base;
    return {
      ...envelope,
      previousHash: row.previous_hash,
      eventHash: row.event_hash
    } as StoredEvent;
  }
}
