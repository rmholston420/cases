/**
 * Audit completion (Slice 1, spec §S3*: "Critical findings raise an
 * algedonic event and degrade readiness").
 *
 * This application service is the S3* terminal-audit WIRING. The pure
 * inspection lives in RunAuditor (separate service, check 14); this
 * service owns the side effects the audit must produce once a run is
 * terminal:
 *
 *   1. For every finding, append a durable `cases.audit.finding-raised.v1`
 *      event on the run's own lane (in severity order).
 *   2. Append a durable `cases.audit.completed.v1` event carrying the
 *      outcome (passed | degraded | failed).
 *   3. For every CRITICAL finding, raise one algedonic signal through the
 *      AlgedonicPort (which journals it on the run lane AND degrades
 *      readiness — see JournalAlgedonicRaiser).
 *
 * Journaling happens on the run's own lane because the run is terminal by
 * the time this runs (the orchestrator hooks this at the terminal path):
 * there is no competing writer, so a plain append is safe. The run's
 * OPERATIONAL events are never touched (check 15): every event appended
 * here is new, after the terminal event, and no existing event is ever
 * rewritten.
 *
 * Failure semantics: if the finding/audit events cannot be journaled, the
 * failure is itself an `audit_journal_failure` — one algedonic signal is
 * raised under that trigger (readiness degrades) and the error re-thrown
 * so the orchestrator can record the terminal reason honestly. A signal
 * raise failure is likewise recorded as an `audit_journal_failure` signal
 * and re-thrown. The audit never silently passes.
 */
import type { DomainEventInput, EventJournalPort } from "@cases/event-journal";
import type { AlgedonicPort } from "../../foundation/ports/governance.js";
import type { AlgedonicSignal } from "../../foundation/domain/policy.js";
import type { ClockPort, IdGeneratorPort } from "../../foundation/ports/supporting.js";
import { algedonicSignalForFinding } from "./algedonic-signal.js";
import {
  type AuditFinding,
  type AuditReport,
  severityRank
} from "../domain/audit.js";
import type { RunAuditor } from "./audit-service.js";

const FINDING_RAISED_DATASCHEMA =
  "https://cases.dev/schemas/event-payloads.schema.json#findingRaised";
const AUDIT_COMPLETED_DATASCHEMA =
  "https://cases.dev/schemas/event-payloads.schema.json#auditCompleted";

export interface AuditCompletionDeps {
  /** The pure inspector (separate service — check 14). */
  readonly auditor: Pick<RunAuditor, "inspectRun">;
  /** Durable journal: audit + algedonic events are appended to the run lane. */
  readonly journal: Pick<EventJournalPort, "append">;
  /** Raises critical-signal effects (journal + readiness degradation). */
  readonly algedonic: AlgedonicPort;
  readonly clock: Pick<ClockPort, "now">;
  readonly ids: Pick<IdGeneratorPort, "newId">;
  /**
   * The terminal projection as known by the executor (check 7 input).
   * The orchestrator passes the run's status + terminalReason.
   */
  readonly projectionFor: (runId: string) => {
    status: string;
    terminalReason: string | null;
  };
  readonly policyVersion: () => string;
}

export interface AuditCompletionResult {
  readonly report: AuditReport;
  /** True when at least one critical finding was raised. */
  readonly criticalRaised: boolean;
}

export class AuditCompletionService {
  constructor(private readonly deps: AuditCompletionDeps) {}

  /**
   * Run the S3* terminal audit for one finished run: inspect, journal the
   * findings + the completed event, and raise algedonic for criticals.
   * Never mutates operational history (check 15).
   */
  async auditTerminal(runId: string): Promise<AuditCompletionResult> {
    const projection = this.deps.projectionFor(runId);
    const report = await this.deps.auditor.inspectRun(runId, projection);

    // 1 + 2: journal findings (worst first, stable order) then the completed event.
    const findings = [...report.findings].sort(
      (a, b) => severityRank(b.severity) - severityRank(a.severity)
    );
    try {
      for (const finding of findings) {
        await this.deps.journal.append(this.findingRaisedEvent(runId, finding));
      }
      await this.deps.journal.append(this.auditCompletedEvent(runId, report));
    } catch (error) {
      // The audit's own record could not be durably written: that is an
      // audit_journal_failure. Raise it (degrades readiness) and re-throw.
      await this.raiseAuditJournalFailure(
        runId,
        `terminal audit events for run ${runId} could not be journaled: ${safeMessage(error)}`
      );
      throw error;
    }

    // 3: one algedonic signal per critical finding.
    const raised: AlgedonicSignal[] = [];
    for (const finding of findings) {
      const signal = algedonicSignalForFinding(finding, runId, this.deps.clock.now());
      if (signal === null) {
        continue; // non-critical: journaled above, no algedonic effect
      }
      try {
        await this.deps.algedonic.raise(signal);
      } catch (error) {
        await this.raiseAuditJournalFailure(
          runId,
          `algedonic signal for run ${runId} (${signal.trigger}) could not be recorded: ${safeMessage(error)}`
        );
        throw error;
      }
      raised.push(signal);
    }

    return { report, criticalRaised: raised.length > 0 };
  }

  private findingRaisedEvent(
    runId: string,
    finding: AuditFinding
  ): DomainEventInput {
    return {
      id: this.deps.ids.newId("event"),
      time: this.deps.clock.now(),
      type: "cases.audit.finding-raised.v1",
      subject: runId,
      dataschema: FINDING_RAISED_DATASCHEMA,
      runId,
      correlationId: runId,
      policyVersion: this.deps.policyVersion(),
      data: {
        severity: finding.severity,
        code: finding.code,
        summary: finding.summary
      }
    };
  }

  private auditCompletedEvent(runId: string, report: AuditReport): DomainEventInput {
    return {
      id: this.deps.ids.newId("event"),
      time: this.deps.clock.now(),
      type: "cases.audit.completed.v1",
      subject: runId,
      dataschema: AUDIT_COMPLETED_DATASCHEMA,
      runId,
      correlationId: runId,
      policyVersion: this.deps.policyVersion(),
      data: {
        outcome: report.outcome,
        checkedAt: report.checkedAt
      }
    };
  }

  /**
   * Last-resort algedonic raise when the audit cannot record its own
   * events. Best-effort: if THIS raise also fails, there is nothing left
   * to do — the original error is the one that propagates.
   */
  private async raiseAuditJournalFailure(runId: string, summary: string): Promise<void> {
    const signal: AlgedonicSignal = {
      trigger: "audit_journal_failure",
      severity: "critical",
      summary,
      runId,
      raisedAt: this.deps.clock.now()
    };
    try {
      await this.deps.algedonic.raise(signal);
    } catch {
      // Swallow: no fallback left. The original failure re-throws by the caller.
    }
  }
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}
