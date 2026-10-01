/**
 * Journal → run read-model projection (Reliability 7, ADR-0017).
 *
 * The in-memory read model (the orchestrator's run map) is empty after a
 * restart, so durable run history is invisible to the API until it is
 * rebuilt from the journal. This is a PURE projection: it reads the journal,
 * replays each run's event lane, and returns a `RunRecord` per run — no
 * writes, no side effects, no clock or ID reads.
 *
 * What survives a rebuild, and what doesn't:
 *   - status / terminalReason: replayed from the event lane (G2's orphan
 *     recovery guarantees every non-rejected lane ends at exactly one
 *     terminal event, so the replay is total).
 *   - model / policyVersion: from the `run.requested` mandate (durable).
 *   - constitutionVersion / constitutionDigest: from the `run.requested`
 *     mandate (durable; Governance 1). null for lanes journaled before the
 *     field existed (backward-compatible).
 *   - requestedAt: the `run.requested` envelope's timestamp (durable).
 *   - threadId: NULL. It is held only on the in-memory aggregate (spec
 *     §Slice 1) and is never journaled, so it cannot be restored. Documented
 *     limit, not a bug.
 *   - queuePosition: NULL. The admission queue is in-memory and empty after
 *     a restart; a restored run is never queued.
 *
 * Rejected lanes are skipped: a policy denial journals `run.rejected` with
 * NO `run.requested` (denial precedes run creation), so the lane has no
 * mandate and the run was never a real run — the API never exposed it, and
 * the projection must not invent one.
 */
import type { EventJournalPort } from "@cases/event-journal";
import type { RunStatus, TerminalReason } from "@cases/contracts";
import type { RunRecord } from "./run-orchestrator.js";

/** The event types that advance the run lifecycle, and the status each
 * produces. `cancellation-requested` is deliberately absent: it sets a flag
 * but does not change RunStatus (the domain keeps `running`). Terminal
 * events are absorbing and always come last in a well-formed lane. */
const STATUS_BY_EVENT: Readonly<Record<string, RunStatus>> = {
  "cases.run.requested.v1": "requested",
  "cases.run.admitted.v1": "admitted",
  "cases.run.started.v1": "running",
  "cases.run.completed.v1": "completed",
  "cases.run.cancelled.v1": "cancelled",
  "cases.run.failed.v1": "failed"
};

/** The terminal event types and the terminal reason each carries. */
const TERMINAL_REASONS: Readonly<Record<string, TerminalReason>> = {
  "cases.run.completed.v1": "completed",
  "cases.run.cancelled.v1": "cancelled",
  "cases.run.failed.v1": "failed"
};

/** The `run.requested` mandate as journaled (run.ts `requestedEvent`). */
interface RequestedMandate {
  readonly model?: unknown;
  readonly policyVersion?: unknown;
  readonly constitutionVersion?: unknown;
  readonly constitutionDigest?: unknown;
}

function asRequestedMandate(data: unknown): RequestedMandate | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const mandate = (data as { mandate?: unknown }).mandate;
  if (typeof mandate !== "object" || mandate === null) return undefined;
  return mandate as RequestedMandate;
}

/**
 * Rebuild the run read model from the journal. One `RunRecord` per
 * non-rejected run, most recent `requestedAt` first (matching the live
 * `listRuns()` ordering). Empty journal → empty array.
 */
export async function rebuildProjections(
  journal: Pick<EventJournalPort, "listRuns" | "read">
): Promise<RunRecord[]> {
  const runIds = await journal.listRuns();
  const records: RunRecord[] = [];

  for (const runId of runIds) {
    const events = (await journal.read(runId)).slice().sort((a, b) => a.sequence - b.sequence);
    if (events.length === 0) continue;

    // The run's identity lives in the `run.requested` mandate. A lane
    // without one is a rejection (or an anomaly) and is not a run.
    const requested = events.find((e) => e.type === "cases.run.requested.v1");
    if (requested === undefined) continue;
    const mandate = asRequestedMandate(requested.data);
    const model = typeof mandate?.model === "string" ? mandate.model : "";
    const policyVersion = typeof mandate?.policyVersion === "string" ? mandate.policyVersion : "";
    // Governance 1: the constitution the run was governed by, recovered from
    // the durable mandate. null for lanes journaled before the field existed.
    const constitutionVersion =
      typeof mandate?.constitutionVersion === "string" ? mandate.constitutionVersion : null;
    const constitutionDigest =
      typeof mandate?.constitutionDigest === "string" ? mandate.constitutionDigest : null;
    if (model.length === 0) continue;

    // Replay: apply each lifecycle event in order; the terminal event (if
    // any) is last and absorbs.
    let status: RunStatus = "requested";
    let terminalReason: TerminalReason | null = null;
    for (const event of events) {
      const mapped = STATUS_BY_EVENT[event.type];
      if (mapped !== undefined) status = mapped;
      const reason = TERMINAL_REASONS[event.type];
      if (reason !== undefined) terminalReason = reason;
    }

    records.push({
      id: runId,
      threadId: null, // never journaled (in-memory aggregate only)
      status,
      model,
      policyVersion,
      requestedAt: requested.time,
      terminalReason,
      queuePosition: null, // never queued after a restart
      constitutionVersion,
      constitutionDigest
    });
  }

  return records.sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
}
