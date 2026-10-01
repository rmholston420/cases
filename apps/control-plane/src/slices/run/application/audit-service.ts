/**
 * S3* run auditor (Slice 1, spec §S3* Audit Rules).
 *
 * A SEPARATE application service from the S1 executor (check 14). It inspects
 * a finished run's durable event history through the journal port and is
 * strictly read-only over operational history (check 15): it never rewrites,
 * deletes, or re-orders run events — the caller journals the audit's OWN
 * events (finding-raised / completed) after the audit returns.
 *
 * The 15 Slice 1 checks (spec §S3* Audit Rules, numbered in order):
 *   1  exactly one requested event
 *   2  an admitted run has exactly one admitted event
 *   3  a rejected run never starts
 *   4  a started run has exactly one terminal event
 *   5  event sequences are contiguous
 *   6  event hashes form a valid chain
 *   7  the terminal projection agrees with the terminal event
 *   8  a completed message has matching start and end events
 *   9  a cancellation request precedes cancelled state
 *   10 usage never exceeds the admitted budget
 *   11 no reasoning payload persists when policy is discard
 *   12 every event contains the correct policy version and digest
 *   13 every run has a correlation ID
 *   14 separate application service (structural — enforced here)
 *   15 does not mutate operational history (structural — enforced here)
 *
 * Checks 14/15 are properties of THIS module's placement and API surface:
 * it is its own class in the application layer and its journal access is
 * read() only. The integration test proves both.
 */
import type { EventJournalPort, StoredEvent } from "@cases/event-journal";
import { computeEventHash, GENESIS_HASH } from "@cases/event-journal";
import type { FindingSeverity } from "@cases/contracts";
import type { ClockPort } from "../../foundation/ports/supporting.js";
import {
  outcomeFor,
  type AuditFinding,
  type AuditFindingCode,
  type AuditReport
} from "../domain/audit.js";

/** The terminal projection as known by the executor (check 7 input). */
export interface AuditProjection {
  readonly status: string;
  readonly terminalReason: string | null;
}

export interface RunAuditorDeps {
  /** Read-only access to the run's durable event history. */
  readonly journal: Pick<EventJournalPort, "read">;
  /** Deterministic clock for the report timestamp (no framework, no Date). */
  readonly clock: Pick<ClockPort, "now">;
}

const TERMINAL_EVENT_TYPES = [
  "cases.run.cancelled.v1",
  "cases.run.completed.v1",
  "cases.run.failed.v1"
] as const;

/**
 * Audit one finished run. Pure with respect to the journal: reads events,
 * returns a report. Findings are returned, NOT journaled, by this service.
 */
export class RunAuditor {
  constructor(private readonly deps: RunAuditorDeps) {}

  async inspectRun(runId: string, projection?: AuditProjection): Promise<AuditReport> {
    const events = (await this.deps.journal.read(runId, 0))
      .slice()
      .sort((a, b) => a.sequence - b.sequence);
    const findings = [...this.runChecks(events, runId, projection)];

    // Checks 5 and 6 (contiguity + hash chain) are integrity threats when
    // they fail: the durable record of a run cannot be trusted.
    const report: AuditReport = {
      runId,
      outcome: outcomeFor(findings),
      findings,
      checkedAt: this.deps.clock.now()
    };
    return report;
  }

  // -- individual checks; each returns its findings (usually none) --------

  private runChecks(
    events: readonly StoredEvent[],
    runId: string,
    projection: AuditProjection | undefined
  ): AuditFinding[] {
    const out: AuditFinding[] = [];
    const type = (t: string) => events.filter((e) => e.type === t);
    const requested = type("cases.run.requested.v1");
    const admitted = type("cases.run.admitted.v1");
    const rejected = type("cases.run.rejected.v1");
    const started = type("cases.run.started.v1");
    const terminals = events.filter((e) =>
      (TERMINAL_EVENT_TYPES as readonly string[]).includes(e.type)
    );

    // 1. Exactly one requested event — unless the run was rejected, which
    //    journals no requested event (S5 denial precedes run creation).
    if (rejected.length > 0) {
      if (requested.length !== 0) {
        out.push(
          this.finding(
            "requested-count",
            "error",
            `rejected run has ${requested.length} requested events`
          )
        );
      }
    } else if (requested.length !== 1) {
      out.push(
        this.finding(
          "requested-count",
          "error",
          `run has ${requested.length} requested events (expected 1)`
        )
      );
    }

    // 2. An admitted run has exactly one admitted event.
    if (admitted.length > 0 || started.length > 0 || projectionWasAdmitted(projection)) {
      if (admitted.length !== 1) {
        out.push(
          this.finding(
            "admitted-count",
            "error",
            `admitted run has ${admitted.length} admitted events (expected 1)`
          )
        );
      }
    }

    // 3. A rejected run never starts.
    if (rejected.length > 0 && (started.length > 0 || terminals.length > 0)) {
      out.push(
        this.finding(
          "rejected-run-started",
          "critical",
          "rejected run has start or terminal events"
        )
      );
    }

    // 4. A started run has exactly one terminal event.
    if (started.length > 0 && terminals.length !== 1) {
      out.push(
        this.finding(
          "terminal-count",
          "error",
          `started run has ${terminals.length} terminal events (expected 1)`
        )
      );
    }

    // 5. Event sequences are contiguous (1..N, no gaps, no duplicates).
    out.push(...this.checkContiguity(events));

    // 6. Event hashes form a valid chain.
    out.push(...this.checkHashChain(events));

    // 7. The terminal projection agrees with the terminal event.
    out.push(...this.checkProjection(events, projection));

    // 8. A completed message has a matching start event (same messageId).
    out.push(...this.checkMessagePairing(events));

    // 9. A cancellation request precedes cancelled state.
    const cancelled = type("cases.run.cancelled.v1");
    if (cancelled.length > 0) {
      const reqSeq = type("cases.run.cancellation-requested.v1")[0]?.sequence;
      const termSeq = cancelled[0]?.sequence ?? Infinity;
      if (reqSeq === undefined || reqSeq > termSeq) {
        out.push(
          this.finding(
            "cancellation-order",
            "error",
            "run.cancelled without a preceding cancellation-requested"
          )
        );
      }
    }

    // 10. Usage never exceeds the admitted budget.
    out.push(...this.checkBudget(events));

    // 11. No reasoning payload persists when policy is discard (Slice 1 is
    //     always discard): no event data may carry a reasoning field.
    for (const e of events) {
      if (hasReasoningPayload(e.data)) {
        out.push(
          this.finding(
            "reasoning-persisted",
            "critical",
            `event ${e.sequence} (${e.type}) carries a reasoning payload`
          )
        );
      }
    }

    // 12. Every event carries the run's policy version, and the requested
    //     mandate embeds the constitution digest.
    out.push(...this.checkPolicyVersion(events, runId));

    // 13. Every event has the run's correlation ID.
    for (const e of events) {
      if (e.correlationId !== runId || e.correlationId.length === 0) {
        out.push(
          this.finding(
            "missing-correlation",
            "error",
            `event ${e.sequence} has correlationId "${e.correlationId}" (expected ${runId})`
          )
        );
        break; // one finding is enough — report the first offender.
      }
    }

    return out;
  }

  private checkContiguity(events: readonly StoredEvent[]): AuditFinding[] {
    for (let i = 0; i < events.length; i++) {
      const expected = i + 1;
      const actual = events[i]?.sequence;
      if (actual !== expected) {
        return [
          this.finding(
            "sequence-gap",
            "critical",
            `sequence discontinuity at position ${i + 1}: expected ${expected}, got ${actual}`
          )
        ];
      }
    }
    return [];
  }

  private checkHashChain(events: readonly StoredEvent[]): AuditFinding[] {
    let previous = GENESIS_HASH;
    for (const e of events) {
      if (e.previousHash !== previous) {
        return [
          this.finding(
            "hash-chain-break",
            "critical",
            `event ${e.sequence}: previousHash does not match prior event hash`
          )
        ];
      }
      const { previousHash: _p, eventHash: _h, ...envelope } = e;
      previous = computeEventHash(previous, envelope as Record<string, unknown>);
    }
    return [];
  }

  private checkProjection(
    events: readonly StoredEvent[],
    projection: AuditProjection | undefined
  ): AuditFinding[] {
    const terminal = events.find((e) =>
      (TERMINAL_EVENT_TYPES as readonly string[]).includes(e.type)
    );
    if (terminal === undefined || projection === undefined) {
      return []; // audit runs on terminal runs; nothing to compare otherwise
    }
    const expectedStatus: Record<string, { status: string; reason: string }> = {
      "cases.run.completed.v1": { status: "completed", reason: "completed" },
      "cases.run.cancelled.v1": { status: "cancelled", reason: "cancelled" },
      "cases.run.failed.v1": { status: "failed", reason: "failed" }
    };
    const want = expectedStatus[terminal.type];
    if (want === undefined) return [];
    if (projection.status !== want.status || projection.terminalReason !== want.reason) {
      return [
        this.finding(
          "projection-mismatch",
          "error",
          `projection ${projection.status}/${projection.terminalReason} disagrees with terminal event ${terminal.type}`
        )
      ];
    }
    return [];
  }

  private checkMessagePairing(events: readonly StoredEvent[]): AuditFinding[] {
    const startedIds = new Set(
      events
        .filter((e) => e.type === "cases.message.started.v1")
        .map((e) => (e.data as { messageId?: string }).messageId)
    );
    const out: AuditFinding[] = [];
    for (const e of events.filter((e) => e.type === "cases.message.completed.v1")) {
      const messageId = (e.data as { messageId?: string }).messageId;
      if (messageId === undefined || !startedIds.has(messageId)) {
        out.push(
          this.finding(
            "message-pairing",
            "error",
            `message.completed at ${e.sequence} has no matching message.started`
          )
        );
      }
    }
    return out;
  }

  private checkBudget(events: readonly StoredEvent[]): AuditFinding[] {
    const mandate = (
      events.find((e) => e.type === "cases.run.requested.v1")?.data as {
        mandate?: { budget?: { maxOutputTokens?: number } };
      }
    )?.mandate;
    const maxOutputTokens = mandate?.budget?.maxOutputTokens;
    if (maxOutputTokens === undefined) {
      return []; // no mandate recorded → check 1 already flags it
    }
    let outputTokens = 0;
    for (const e of events.filter((e) => e.type === "cases.inference.usage-recorded.v1")) {
      const usage = (e.data as { usage?: { outputTokens?: number } }).usage;
      outputTokens += usage?.outputTokens ?? 0;
    }
    if (outputTokens > maxOutputTokens) {
      return [
        this.finding(
          "usage-over-budget",
          "error",
          `recorded output tokens ${outputTokens} exceed admitted budget ${maxOutputTokens}`
        )
      ];
    }
    return [];
  }

  private checkPolicyVersion(events: readonly StoredEvent[], _runId: string): AuditFinding[] {
    if (events.length === 0) return [];
    const first = events[0];
    const version = first?.policyVersion;
    for (const e of events) {
      if (e.policyVersion !== version || e.policyVersion.length === 0) {
        return [
          this.finding(
            "policy-version-mismatch",
            "error",
            `event ${e.sequence} has policyVersion "${e.policyVersion}" (expected "${version}")`
          )
        ];
      }
    }
    // The requested mandate must embed the constitution digest.
    const requested = events.find((e) => e.type === "cases.run.requested.v1");
    if (requested !== undefined) {
      const mandate = (
        requested.data as {
          mandate?: { constitutionDigest?: string };
        }
      ).mandate;
      if (mandate?.constitutionDigest === undefined) {
        return [
          this.finding(
            "policy-version-mismatch",
            "error",
            "requested mandate does not embed the constitution digest"
          )
        ];
      }
    }
    return [];
  }

  private finding(
    code: AuditFindingCode,
    severity: FindingSeverity,
    summary: string
  ): AuditFinding {
    return { code, severity, summary };
  }
}

// -- helpers ---------------------------------------------------------------

function projectionWasAdmitted(projection: AuditProjection | undefined): boolean {
  if (projection === undefined) return false;
  return ["admitted", "running", "completed", "cancelled", "failed"].includes(projection.status);
}

/**
 * True when any event payload carries a reasoning field at ANY depth
 * (Slice 1 policy is always discard). A leaked reasoning blob could sit at
 * any level of the payload tree, so the scan is recursive.
 */
function hasReasoningPayload(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasReasoningPayload);
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  return Object.keys(value).some(
    (key) =>
      key.toLowerCase().includes("reasoning") ||
      hasReasoningPayload((value as Record<string, unknown>)[key])
  );
}
