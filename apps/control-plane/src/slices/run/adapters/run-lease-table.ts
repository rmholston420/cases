/**
 * In-process run lease table (S2 execution lane, spec §Limits).
 *
 * Admitted runs hold a lease until their terminal event commits. The
 * table caps concurrent execution at RUN_LIMITS.maxConcurrentRuns (2);
 * the orchestrator's bounded queue handles overflow (429 when full).
 *
 * Slice 1 scope: a single control-plane process, so the table is
 * in-memory. The RunLeasePort boundary keeps a shared/persisted
 * implementation replaceable in a later slice without touching the
 * application layer (ADR-0003).
 */
import { RUN_LIMITS } from "../domain/run.js";

export class InMemoryRunLeaseTable {
  private readonly held = new Set<string>();

  constructor(readonly capacity: number = RUN_LIMITS.maxConcurrentRuns) {
    if (capacity < 1) {
      throw new Error(`lease capacity must be >= 1, got ${capacity}`);
    }
  }

  /**
   * Attempt to hold a lease for the run. Idempotent per run: a run that
   * already holds a lease keeps it (double-acquire is a no-op true).
   * Returns false when at capacity — the caller then applies the queue
   * decision (ADR-0011).
   */
  async acquire(runId: string): Promise<boolean> {
    if (this.held.has(runId)) {
      return true;
    }
    if (this.held.size >= this.capacity) {
      return false;
    }
    this.held.add(runId);
    return true;
  }

  /** Release a run's lease. Idempotent: releasing an unheld id is a no-op. */
  async release(runId: string): Promise<void> {
    this.held.delete(runId);
  }

  /** Number of held leases (0..capacity). */
  async heldCount(): Promise<number> {
    return this.held.size;
  }
}
