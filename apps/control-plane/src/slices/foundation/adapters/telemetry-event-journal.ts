/**
 * Telemetry event journal (G4c3b, spec §Observability).
 *
 * A decorator over `EventJournalPort` that wraps every append in the
 * `cases.journal.append` span and records the `cases_journal_append_duration_seconds`
 * histogram + `cases_journal_append_failures_total` counter. Because it wraps
 * the port itself, every consumer — orchestrator, audit, algedonic, recovery —
 * gets the span in one place; no per-call-site instrumentation.
 *
 * Lives in `foundation/adapters/` (depcruise-permitted for framework imports),
 * so it takes the canonical `@cases/observability` `Telemetry` type directly —
 * no slice-local mirror needed.
 *
 * `cases.event.sequence` is read from the stored event (the journal assigns
 * it — the envelope's `sequence` is a journal-assigned field); `cases.event.type`
 * is the event's `type` (an allow-listed attribute). No prompt/response content
 * is ever an attribute.
 */
import { performance } from "node:perf_hooks";
import type { DomainEventInput, EventJournalPort, StoredEvent } from "@cases/event-journal";
import type { Telemetry, TelemetryCounter, TelemetryHistogram } from "@cases/observability";

export class TelemetryEventJournal implements EventJournalPort {
  private readonly duration: TelemetryHistogram;
  private readonly failures: TelemetryCounter;

  constructor(
    private readonly inner: EventJournalPort,
    private readonly telemetry: Telemetry
  ) {
    // Instruments created at construction — the composition root constructs
    // this AFTER `observability.start()` (ADR-0021 ordering) so they bind to
    // the live global meter, not a no-op proxy.
    this.duration = telemetry.meter.histogram("cases_journal_append_duration_seconds", {
      unit: "s"
    });
    this.failures = telemetry.meter.counter("cases_journal_append_failures_total", {
      unit: "error"
    });
  }

  /** Wrap one append in the span, record duration + failures, rethrow on error. */
  private async instrumented<T>(
    runId: string,
    eventType: string,
    op: () => Promise<StoredEvent<T>>
  ): Promise<StoredEvent<T>> {
    const result = await this.telemetry.tracer.runInSpan(
      "cases.journal.append",
      {
        "cases.run.id": runId,
        "cases.event.type": eventType
      },
      async (span) => {
        const start = performance.now();
        try {
          const stored = await op();
          span.setAttribute("cases.event.sequence", stored.sequence);
          return stored;
        } catch (error) {
          span.recordError(error);
          this.failures.add(1, {
            "cases.run.id": runId,
            "cases.event.type": eventType
          });
          throw error;
        } finally {
          this.duration.record((performance.now() - start) / 1000, {
            "cases.run.id": runId,
            "cases.event.type": eventType
          });
        }
      }
    );
    return result as StoredEvent<T>;
  }

  async append<T>(input: DomainEventInput<T>): Promise<StoredEvent<T>> {
    return this.instrumented<T>(input.runId, input.type, () => this.inner.append<T>(input));
  }

  async appendExpected<T>(
    input: DomainEventInput<T>,
    expectedPreviousSequence: number
  ): Promise<StoredEvent<T>> {
    return this.instrumented<T>(input.runId, input.type, () =>
      this.inner.appendExpected<T>(input, expectedPreviousSequence)
    );
  }

  async appendIdempotent<T>(
    input: DomainEventInput<T> & { idempotencyKey: string }
  ): Promise<{ event: StoredEvent<T>; alreadyApplied: boolean }> {
    const result = (await this.telemetry.tracer.runInSpan(
      "cases.journal.append",
      {
        "cases.run.id": input.runId,
        "cases.event.type": input.type
      },
      async (span) => {
        const start = performance.now();
        try {
          const stored = await this.inner.appendIdempotent<T>(input);
          span.setAttribute("cases.event.sequence", stored.event.sequence);
          return stored;
        } catch (error) {
          span.recordError(error);
          this.failures.add(1, {
            "cases.run.id": input.runId,
            "cases.event.type": input.type
          });
          throw error;
        } finally {
          this.duration.record((performance.now() - start) / 1000, {
            "cases.run.id": input.runId,
            "cases.event.type": input.type
          });
        }
      }
    )) as { event: StoredEvent<T>; alreadyApplied: boolean };
    return result;
  }

  async read(runId: string, afterSequence?: number): Promise<StoredEvent[]> {
    return this.inner.read(runId, afterSequence);
  }
  async lastSequence(runId: string): Promise<number> {
    return this.inner.lastSequence(runId);
  }
  async listRuns(): Promise<string[]> {
    return this.inner.listRuns();
  }
  async hasIdempotencyKey(runId: string, key: string): Promise<boolean> {
    return this.inner.hasIdempotencyKey(runId, key);
  }
  async close(): Promise<void> {
    return this.inner.close();
  }
}
