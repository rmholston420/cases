/**
 * Orphan-run recovery (Reliability 6, ADR-0016).
 *
 * On journal open, a run whose durable lane has NO terminal event
 * (completed / cancelled / failed) is an orphan: the process that owned it
 * died mid-flight (restart or crash). The in-memory read model is empty
 * after a restart, so the orphan is invisible to the API — but the journal
 * still holds a lane that would break projection rebuild (G3) and any direct
 * journal query. We close each orphan's lane with a terminal
 * `cases.run.failed.v1` carrying an `orphan-recovered` error code, so every
 * durable lane ends at a terminal status.
 *
 * Concurrency: the terminal event is appended with `appendExpected` at the
 * lane's current sequence. If the lane advanced between the read and the
 * append (Slice 1 is single-node so no live writer exists, but the guard is
 * cheap and makes the policy correct under the port contract), we skip the
 * run rather than clobber it.
 *
 * Idempotent: a second pass finds every lane already terminal and recovers
 * nothing.
 */
import type { DomainEventInput } from "@cases/event-journal";
import { SequenceMismatchError } from "@cases/event-journal";
import type { EventJournalPort } from "@cases/event-journal";
import type { ClockPort, IdGeneratorPort } from "../../foundation/ports/supporting.js";

/** Event types that mark a run's lane as durably closed. */
const TERMINAL_EVENT_TYPES: ReadonlySet<string> = new Set([
  "cases.run.completed.v1",
  "cases.run.cancelled.v1",
  "cases.run.failed.v1"
]);

/** Stable error code recorded on recovered lanes (auditable, distinguishes
 * a crash-recovered run from a run that failed during its own execution). */
export const ORPHAN_RECOVERED_ERROR_CODE = "orphan-recovered";

export interface OrphanRecoveryDeps {
  readonly journal: EventJournalPort;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;
}

export type OrphanSkipReason = "already-terminal" | "empty-lane" | "concurrency";

export interface OrphanRecoveryResult {
  readonly runId: string;
  /** True when this pass appended a terminal event to the lane. */
  readonly recovered: boolean;
  /** Why the lane was left alone, when `recovered` is false. */
  readonly skipReason?: OrphanSkipReason;
}

/**
 * Sweep the journal for non-terminal run lanes and close each one with a
 * terminal `failed` event. Returns one result per examined run.
 */
export async function recoverOrphanedRuns(
  deps: OrphanRecoveryDeps
): Promise<OrphanRecoveryResult[]> {
  const results: OrphanRecoveryResult[] = [];
  const runIds = await deps.journal.listRuns();

  for (const runId of runIds) {
    const events = await deps.journal.read(runId);
    if (events.length === 0) {
      results.push({ runId, recovered: false, skipReason: "empty-lane" });
      continue;
    }

    if (events.some((event) => TERMINAL_EVENT_TYPES.has(event.type))) {
      results.push({ runId, recovered: false, skipReason: "already-terminal" });
      continue;
    }

    const last = events[events.length - 1];
    if (last === undefined) {
      results.push({ runId, recovered: false, skipReason: "empty-lane" });
      continue;
    }
    const input: DomainEventInput = {
      id: deps.ids.newId("event"),
      time: deps.clock.now(),
      type: "cases.run.failed.v1",
      subject: runId,
      dataschema:
        "https://cases.dev/schemas/event-payloads.schema.json#runFailed",
      correlationId: runId,
      runId,
      // Reuse the lane's own policy version so the recovered event is a
      // legitimate member of the run's envelope series.
      policyVersion: last.policyVersion,
      data: {
        terminalReason: "failed" as const,
        errorCode: ORPHAN_RECOVERED_ERROR_CODE,
        safeSummary:
          "run lane found without a terminal event on journal open; closed as failed by orphan recovery (Reliability 6)"
      }
    };

    try {
      await deps.journal.appendExpected(input, last.sequence);
      results.push({ runId, recovered: true });
    } catch (err) {
      if (err instanceof SequenceMismatchError) {
        results.push({ runId, recovered: false, skipReason: "concurrency" });
      } else {
        throw err;
      }
    }
  }

  return results;
}
