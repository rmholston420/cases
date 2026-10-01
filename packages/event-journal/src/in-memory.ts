/**
 * In-memory journal for unit tests and integration tests.
 *
 * Behaves identically to the SQLite adapter for the port contract:
 * per-run sequences from 1, hash chain, optimistic concurrency,
 * idempotency keyed by (runId, key). NOT persistent — process death loses
 * state.
 */
import type { DomainEventInput } from "./envelope.js";
import type { EventJournalPort, StoredEvent } from "./port.js";
import { SequenceMismatchError } from "./port.js";
import { GENESIS_HASH, computeEventHash } from "./hash-chain.js";

export type InMemoryJournalOptions = Record<string, never>;

export class InMemoryJournal implements EventJournalPort {
  private readonly events = new Map<string, StoredEvent[]>(); // runId -> events
  private readonly idempotency = new Map<string, number>(); // `${runId}::${key}` -> sequence
  private closed = false;

  constructor(_options: InMemoryJournalOptions = {}) {}

  private ensureOpen(): void {
    if (this.closed) {
      throw new Error("journal is closed");
    }
  }

  private buildStoredEvent<T>(
    input: DomainEventInput<T>,
    sequence: number,
    previousHash: string
  ): StoredEvent<T> {
    const base: Record<string, unknown> = {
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
    if (input.causationId !== undefined) base["causationId"] = input.causationId;
    if (input.traceparent !== undefined) base["traceparent"] = input.traceparent;
    const stored = computeEventHash(previousHash, base);
    return { ...base, previousHash, eventHash: stored } as unknown as StoredEvent<T>;
  }

  async append<T>(input: DomainEventInput<T>): Promise<StoredEvent<T>> {
    this.ensureOpen();
    const runEvents = this.events.get(input.runId) ?? [];
    const previous = runEvents.length > 0 ? runEvents[runEvents.length - 1] : undefined;
    const sequence = (previous?.sequence ?? 0) + 1;
    const stored = this.buildStoredEvent(input, sequence, previous?.eventHash ?? GENESIS_HASH);
    this.events.set(input.runId, [...runEvents, stored]);
    return stored;
  }

  async appendExpected<T>(
    input: DomainEventInput<T>,
    expectedPreviousSequence: number
  ): Promise<StoredEvent<T>> {
    this.ensureOpen();
    const runEvents = this.events.get(input.runId) ?? [];
    const actual = runEvents.length > 0 ? (runEvents[runEvents.length - 1]?.sequence ?? 0) : 0;
    if (actual !== expectedPreviousSequence) {
      throw new SequenceMismatchError(input.runId, expectedPreviousSequence, actual);
    }
    const previous = runEvents.length > 0 ? runEvents[runEvents.length - 1] : undefined;
    const stored = this.buildStoredEvent(input, actual + 1, previous?.eventHash ?? GENESIS_HASH);
    this.events.set(input.runId, [...runEvents, stored]);
    return stored;
  }

  async read(runId: string, afterSequence = 0): Promise<StoredEvent[]> {
    this.ensureOpen();
    const runEvents = this.events.get(runId) ?? [];
    return runEvents.filter((e) => e.sequence > afterSequence);
  }

  async lastSequence(runId: string): Promise<number> {
    this.ensureOpen();
    const runEvents = this.events.get(runId) ?? [];
    return runEvents.length > 0 ? (runEvents[runEvents.length - 1]?.sequence ?? 0) : 0;
  }

  async listRuns(): Promise<string[]> {
    this.ensureOpen();
    const ids = [...this.events.keys()].filter(
      (runId) => (this.events.get(runId)?.length ?? 0) > 0
    );
    // Deterministic order: insertion order is already chronological in memory.
    return ids;
  }

  async hasIdempotencyKey(runId: string, key: string): Promise<boolean> {
    this.ensureOpen();
    return this.idempotency.has(`${runId}::${key}`);
  }

  async appendIdempotent<T>(
    input: DomainEventInput<T> & { idempotencyKey: string }
  ): Promise<{ event: StoredEvent<T>; alreadyApplied: boolean }> {
    this.ensureOpen();
    const key = `${input.runId}::${input.idempotencyKey}`;
    const existingSeq = this.idempotency.get(key);
    if (existingSeq !== undefined) {
      const runEvents = this.events.get(input.runId) ?? [];
      const existing = runEvents.find((e) => e.sequence === existingSeq);
      if (!existing) {
        throw new Error(`idempotency key ${key} found but event missing — journal corruption`);
      }
      return { event: existing as StoredEvent<T>, alreadyApplied: true };
    }
    const { idempotencyKey: _key, ...withoutKey } = input;
    const event = await this.append<T>(withoutKey);
    this.idempotency.set(key, event.sequence);
    return { event, alreadyApplied: false };
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  /** Test helper: stored events for a run. */
  stored(runId: string): readonly StoredEvent[] {
    return this.events.get(runId) ?? [];
  }
}
