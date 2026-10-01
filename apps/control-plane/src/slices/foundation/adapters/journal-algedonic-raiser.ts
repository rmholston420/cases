/**
 * Algedonic raiser (Slice 1, spec §S3*: "Critical findings raise an
 * algedonic event and degrade readiness").
 *
 * Concrete AlgedonicPort (foundation): it journals the signal as a durable
 * `cases.algedonic.signal-raised.v1` event on the RUN's own lane (the run
 * is terminal by the time the audit runs, so there is no competing writer
 * and the run's chain simply extends) and, for critical signals, degrades
 * the process's readiness.
 *
 * Journaling the signal on the run lane (rather than a separate lane)
 * keeps the algedonic signal co-replayable with the run's evidence — the
 * audit trail of WHY the signal fired (the finding-raised events) and the
 * signal itself appear together on `GET /api/v1/runs/:runId/events`. The
 * run's operational events are never touched (S3* check 15): the appends
 * here are NEW events after the terminal one.
 *
 * A journal failure to record the algedonic event is itself a
 * `audit_journal_failure` and is re-thrown after a fallback degradation:
 * the failure mode must never silently pass.
 */
import type { DomainEventInput, EventJournalPort } from "@cases/event-journal";
import type { AlgedonicSignal } from "../domain/policy.js";
import type { ReadinessComponent } from "../domain/health.js";
import type { ClockPort, IdGeneratorPort } from "../ports/supporting.js";

/** The run-lane event that records an algedonic signal. */
const ALGEDONIC_DATASCHEMA =
  "https://cases.dev/schemas/event-payloads.schema.json#algedonicSignalRaised";

export interface JournalAlgedonicRaiserDeps {
  /** Durable journal: the signal is appended to the run lane. */
  readonly journal: Pick<EventJournalPort, "append">;
  /** The readiness registry to degrade on critical signals. */
  readonly readiness: { degrade(component: ReadinessComponent, detail: string): void };
  readonly clock: Pick<ClockPort, "now">;
  readonly ids: Pick<IdGeneratorPort, "newId">;
  /**
   * The readiness component a critical audit finding degrades. An audit
   * integrity threat means the run-evidence pipeline cannot be trusted —
   * "inference" (the run-execution lane) is the component whose health is
   * in question, not the database.
   */
  readonly degradedComponent: ReadinessComponent;
  /** Policy version stamped on the signal event (audit lane metadata). */
  readonly policyVersion: () => string;
}

export class JournalAlgedonicRaiser {
  constructor(private readonly deps: JournalAlgedonicRaiserDeps) {}

  async raise(signal: AlgedonicSignal): Promise<void> {
    const runId = signal.runId;
    if (runId === undefined) {
      throw new Error(
        "JournalAlgedonicRaiser: algedonic signal has no runId (cannot be journaled)"
      );
    }
    const input: DomainEventInput = {
      id: this.deps.ids.newId("event"),
      time: this.deps.clock.now(),
      type: "cases.algedonic.signal-raised.v1",
      subject: runId,
      dataschema: ALGEDONIC_DATASCHEMA,
      runId,
      correlationId: runId,
      policyVersion: this.deps.policyVersion(),
      data: {
        trigger: signal.trigger,
        severity: signal.severity,
        summary: signal.summary
      }
    };
    try {
      await this.deps.journal.append(input);
    } catch (error) {
      // Fallback: even if the journal append fails, a critical signal must
      // still degrade readiness (spec: degrade readiness is not optional
      // for critical findings). Then re-throw — the caller must know the
      // signal was not durably recorded.
      if (signal.severity === "critical") {
        this.deps.readiness.degrade(
          this.deps.degradedComponent,
          `critical algedonic signal ${signal.trigger} for run ${runId} could not be journaled: ${safeMessage(error)}`
        );
      }
      throw error;
    }
    if (signal.severity === "critical") {
      this.deps.readiness.degrade(
        this.deps.degradedComponent,
        `critical algedonic signal ${signal.trigger} for run ${runId}`
      );
    }
  }
}

function safeMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 200) : "unknown error";
}
