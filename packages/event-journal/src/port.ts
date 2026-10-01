/**
 * Event journal port (hexagonal boundary, ADR-0004, spec §Journal ports).
 *
 * Domain and application layers depend only on this interface. The SQLite
 * adapter (WAL, hash chain, transactional append + projection update) lives
 * in the control plane's adapters layer; the in-memory implementation
 * supports unit and integration tests.
 */
import type { DomainEvent, DomainEventInput } from "./envelope.js";

export interface EventJournalPort {
  /**
   * Append one event atomically. Sequence is assigned by the journal
   * (per-run, begins at 1). Returns the stored event with sequence and
   * hash-chain fields.
   */
  append<T>(input: DomainEventInput<T>): Promise<StoredEvent<T>>;

  /**
   * Append with optimistic concurrency: fails with SequenceMismatchError
   * when the run's current sequence is not `expectedPreviousSequence`
   * (0 for the first event of a run).
   */
  appendExpected<T>(
    input: DomainEventInput<T>,
    expectedPreviousSequence: number
  ): Promise<StoredEvent<T>>;

  /** All events of a run after a sequence (0 = from the start), in order. */
  read(runId: string, afterSequence?: number): Promise<StoredEvent[]>;

  /** Latest assigned sequence for a run (0 if none). */
  lastSequence(runId: string): Promise<number>;

  /** Distinct run ids present in the journal, oldest-created first. */
  listRuns(): Promise<string[]>;

  /** True if an idempotency key was already recorded for the run. */
  hasIdempotencyKey(runId: string, key: string): Promise<boolean>;

  /**
   * Append once per (runId, key): returns the existing event when the key
   * was already recorded, so retries never double-apply.
   */
  appendIdempotent<T>(
    input: DomainEventInput<T> & { idempotencyKey: string }
  ): Promise<{ event: StoredEvent<T>; alreadyApplied: boolean }>;

  close(): Promise<void>;
}

/** Stored event: envelope plus the journal-assigned hash chain. */
export interface StoredEvent<T = unknown> extends DomainEvent<T> {
  /** SHA-256 hex of the previous event (empty string for sequence 1). */
  readonly previousHash: string;
  /** SHA-256 hex over canonical(previousHash, envelope). */
  readonly eventHash: string;
}

export class JournalError extends Error {
  override readonly name: string = "JournalError";
  constructor(message: string) {
    super(message);
  }
}

/** Optimistic-concurrency failure: the run advanced underneath the writer. */
export class SequenceMismatchError extends JournalError {
  override readonly name = "SequenceMismatchError";
  constructor(
    readonly runId: string,
    readonly expected: number,
    readonly actual: number
  ) {
    super(
      `sequence mismatch for run ${runId}: expected previous ${expected}, actual ${actual}`
    );
  }
}

/** Stored integrity failure (corruption, hash-chain break). */
export class JournalIntegrityError extends JournalError {
  override readonly name = "JournalIntegrityError";
  constructor(message: string) {
    super(message);
  }
}
