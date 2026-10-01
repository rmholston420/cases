/**
 * Run use cases (S3 admission + S2 execution lane, spec §Backend sequence).
 *
 * HTTP request → schema validation → S5 policy → S3 admission → S2 lease →
 * durable run.requested → durable run.admitted → durable run.started →
 * inference → durable message events → terminal event → lease release.
 *
 * Application layer: orchestrates domain + ports only. No framework, no
 * timers, no clock reads — time comes from the ClockPort, IDs from the
 * IdGeneratorPort (deterministic in tests).
 */
import type { DomainEventInput, EventJournalPort, StoredEvent } from "@cases/event-journal";
import type { ClockPort, IdGeneratorPort } from "../../../slices/foundation/ports/supporting.js";
import type { PolicyPort } from "../../../slices/foundation/ports/governance.js";
import {
  admitRun,
  createRun,
  markCancelled,
  markCompleted,
  markFailed,
  requestCancellation,
  requestedEvent,
  startRun,
  type Run,
  type RunEventDraft
} from "../domain/run.js";
import { QueueFullError, RunDomainError, RunNotFoundError } from "../domain/errors.js";
import type { InferencePort, InferenceFrame, RunLeasePort } from "../ports/inference.js";
import type {
  RunTelemetry,
  TelemetryCounter,
  TelemetryGauge,
  TelemetryHistogram,
  TelemetrySpan
} from "../ports/telemetry.js";
import { NOOP_TELEMETRY } from "../ports/telemetry.js";

/** The run record as exposed to read models and the API (safe fields only). */
export interface RunRecord {
  readonly id: string;
  readonly threadId: string | null;
  readonly status: Run["status"];
  readonly model: string;
  readonly policyVersion: string;
  readonly requestedAt: string;
  readonly terminalReason: Run["terminalReason"];
  /** 1-based position in the in-memory admission queue; null when not queued (ADR-0011). */
  readonly queuePosition: number | null;
  /**
   * Governance 1 (DoD: "Every run records constitution version and digest"):
   * the constitution the run was governed by. Live runs carry it from the
   * aggregate; restored runs carry it from the durable run.requested mandate
   * (null for lanes journaled before the field existed).
   */
  readonly constitutionVersion: string | null;
  readonly constitutionDigest: string | null;
}

export interface CreateRunCommand {
  readonly threadId: string | null;
  readonly userPrompt: string;
  readonly model: string;
  readonly temperature: number;
  readonly maxOutputTokens: number;
}

export type CreateRunResult =
  | { readonly status: "accepted"; readonly run: Run; readonly queued: boolean }
  | { readonly status: "denied"; readonly reason: string };

interface RunDependencies {
  readonly journal: EventJournalPort;
  readonly policy: PolicyPort;
  readonly leases: RunLeasePort;
  readonly inference: InferencePort;
  readonly clock: ClockPort;
  readonly ids: IdGeneratorPort;
  /**
   * S3* terminal audit (separate application service — check 14). Wired
   * by the composition root; omitted in tests that only verify the
   * operational sequence.
   */
  readonly audit?: TerminalAuditPort;
  /**
   * G4c2 (ADR-0019): the run-lane telemetry surface (spans + metrics). The
   * composition root passes `observability.telemetry()` (the adapter
   * satisfies this structural port); omitted in tests, where the NOOP
   * fallback makes every span/metric a no-op.
   */
  readonly telemetry?: RunTelemetry;
}

/**
 * The terminal-audit hook as seen by the orchestrator. Implemented by
 * AuditCompletionService (same application layer); the structural port
 * keeps the orchestrator decoupled from its sibling service.
 */
export interface TerminalAuditPort {
  auditTerminal(
    runId: string,
    projection: { status: string; terminalReason: string | null }
  ): Promise<unknown>;
}

/** Materialize a draft into a journalable envelope (ids/times via ports). */
function materialize(
  draft: RunEventDraft,
  runId: string,
  deps: Pick<RunDependencies, "clock" | "ids">
): DomainEventInput {
  return {
    ...draft,
    id: deps.ids.newId("event"),
    time: deps.clock.now(),
    runId
  };
}

export class RunOrchestrator {
  /** Runs by id held for the process lifetime (Slice 1: single node). */
  private readonly runs = new Map<string, Run>();
  private readonly aborters = new Map<string, AbortController>();
  /** Bounded admission queue (spec: default length 8). */
  private readonly queue: string[] = [];
  /**
   * Restored terminal read models (Reliability 7, ADR-0017): run lanes
   * rebuilt from the durable journal at boot. Read-only — every restored
   * record is terminal (G2 closes each non-rejected lane), so no mutation
   * path touches them. Live runs in `runs` win on an id collision.
   */
  private readonly restored = new Map<string, RunRecord>();

  /** G4c2 (ADR-0019): effective telemetry surface (NOOP when unwired). */
  private readonly telemetry: RunTelemetry;
  /**
   * G4c2 metric instruments, created once from the meter. Names are the
   * spec `cases_*` run-lane set. (`cases_runs_active`/`cases_runs_queued`
   * are gauges recorded at their mutation points; `_total` are counters;
   * `cases_run_duration_seconds` is a histogram.)
   */
  private readonly instruments: {
    readonly runsRequested: TelemetryCounter;
    readonly runsAdmitted: TelemetryCounter;
    readonly runsRejected: TelemetryCounter;
    readonly runsCompleted: TelemetryCounter;
    readonly runsFailed: TelemetryCounter;
    readonly runsCancelled: TelemetryCounter;
    readonly runsActive: TelemetryGauge;
    readonly runsQueued: TelemetryGauge;
    readonly runDuration: TelemetryHistogram;
  };

  constructor(
    private readonly deps: RunDependencies,
    private readonly queueLength = 8
  ) {
    const telemetry = this.deps.telemetry ?? NOOP_TELEMETRY;
    this.telemetry = telemetry;
    const meter = telemetry.meter;
    this.instruments = {
      runsRequested: meter.counter("cases_runs_requested_total", {
        description: "Runs admitted into the requested state."
      }),
      runsAdmitted: meter.counter("cases_runs_admitted_total", {
        description: "Runs admitted (lease held, execution lane open)."
      }),
      runsRejected: meter.counter("cases_runs_rejected_total", {
        description: "Runs rejected by S5 policy."
      }),
      runsCompleted: meter.counter("cases_runs_completed_total", {
        description: "Runs that reached the completed terminal state."
      }),
      runsFailed: meter.counter("cases_runs_failed_total", {
        description: "Runs that reached the failed terminal state."
      }),
      runsCancelled: meter.counter("cases_runs_cancelled_total", {
        description: "Runs that reached the cancelled terminal state."
      }),
      runsActive: meter.gauge("cases_runs_active", {
        description: "Runs currently in a non-terminal executing state."
      }),
      runsQueued: meter.gauge("cases_runs_queued", {
        description: "Runs currently waiting in the admission queue."
      }),
      runDuration: meter.histogram("cases_run_duration_seconds", {
        description: "Wall-clock duration from run.started to terminal.",
        unit: "s"
      })
    };
  }

  get runCount(): number {
    return this.runs.size;
  }

  get queuedIds(): readonly string[] {
    return this.queue;
  }

  /**
   * `cases_runs_active` gauge (G4c2): the count of live runs in a
   * non-terminal state, derived from the run map at each mutation point.
   * Deriving from status (rather than a maintained set) makes the value
   * drift-free — an id can only be here while one of the lane's states
   * holds it. No attribute set: the value is the plane-wide count.
   */
  private recordActiveGauge(): void {
    let active = 0;
    for (const run of this.runs.values()) {
      if (run.status === "admitted" || run.status === "running") {
        active += 1;
      }
    }
    this.instruments.runsActive.record(active);
  }

  /**
   * `cases_runs_queued` gauge (G4c2): the admission-queue depth, recorded at
   * every enqueue/promote/terminal point so a scrape sees the current depth.
   */
  private recordQueuedGauge(): void {
    this.instruments.runsQueued.record(this.queue.length);
  }

  /**
   * Reliability 7 (ADR-0017): seed the read model from a journal rebuild so
   * a restarted plane serves durable history. Records are restored read-only
   * (they are all terminal); a live run with the same id is never shadowed —
   * it wins on every read path.
   */
  restoreProjections(records: readonly RunRecord[]): number {
    for (const record of records) {
      if (!this.runs.has(record.id)) {
        this.restored.set(record.id, record);
      }
    }
    return records.length;
  }

  /**
   * POST /api/v1/runs. Validates, evaluates S5 policy, journals
   * run.requested (or run.rejected on policy denial), admits, leases and
   * starts the run. Returns "denied" (API 403/422) without a run row when
   * policy fails; throws QueueFullError (429) when the queue is full.
   */
  async createRun(cmd: CreateRunCommand): Promise<CreateRunResult> {
    const runId = this.deps.ids.newId("run");

    // cases.policy.evaluate (spec §Spans) — the S5 gate as a measured child
    // span. Allow-list attributes only; the prompt is never a telemetry
    // value (spec §Spans: "Never place prompt or response content…").
    const policyDecision = (await this.telemetry.tracer.runInSpan(
      "cases.policy.evaluate",
      {
        "cases.run.id": runId,
        "cases.model.id": cmd.model,
        "cases.policy.version": this.deps.policy.policyVersion()
      },
      async () =>
        this.deps.policy.evaluate({
          capability: "model.chat",
          action: `chat model=${cmd.model} tokens=${cmd.maxOutputTokens}`
        })
    )) as Awaited<ReturnType<PolicyPort["evaluate"]>>;

    if (policyDecision.status === "deny") {
      this.instruments.runsRejected.add(1, {
        "cases.run.id": runId,
        "cases.model.id": cmd.model
      });
      const rejected = await this.deps.journal.append({
        id: this.deps.ids.newId("event"),
        time: this.deps.clock.now(),
        type: "cases.run.rejected.v1",
        subject: runId,
        dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRejected",
        correlationId: runId,
        runId,
        policyVersion: this.deps.policy.policyVersion(),
        data: {
          reason: policyDecision.reason,
          policyDecision: {
            status: "deny" as const,
            capability: policyDecision.capability,
            reason: policyDecision.reason
          }
        }
      });
      void rejected;
      return { status: "denied", reason: policyDecision.reason };
    }

    // S3 admission + S2 lease (spec §Limits): a lease-holding run is
    // admitted immediately; otherwise it enters the bounded in-memory
    // queue and stays requested until a lease frees (promotion).
    const hasLease = (await this.telemetry.tracer.runInSpan(
      "cases.coordination.acquire",
      { "cases.run.id": runId, "cases.model.id": cmd.model },
      async () => this.deps.leases.acquire(runId)
    )) as boolean;
    if (!hasLease && this.queue.length >= this.queueLength) {
      throw new QueueFullError();
    }
    if (!hasLease) {
      this.queue.push(runId);
    }

    const run = createRun({
      id: runId,
      threadId: cmd.threadId,
      userPrompt: cmd.userPrompt,
      model: cmd.model,
      temperature: cmd.temperature,
      maxOutputTokens: cmd.maxOutputTokens,
      policyVersion: this.deps.policy.policyVersion(),
      constitutionVersion: this.deps.policy.constitutionVersion(),
      constitutionDigest: this.deps.policy.constitutionDigest(),
      requestedAt: this.deps.clock.now()
    });
    this.runs.set(runId, run);

    this.instruments.runsRequested.add(1, {
      "cases.run.id": runId,
      "cases.model.id": cmd.model
    });
    this.recordQueuedGauge();

    const requested = requestedEvent(run);
    if (requested.event !== null) {
      const stored = await this.deps.journal.appendExpected(
        materialize(requested.event, runId, this.deps),
        run.lastSequence
      );
      run.lastSequence = stored.sequence;
    }

    if (hasLease) {
      // cases.admission.evaluate (spec §Spans) — the S3 admission decision.
      const admitted = (await this.telemetry.tracer.runInSpan(
        "cases.admission.evaluate",
        {
          "cases.run.id": runId,
          "cases.model.id": cmd.model,
          "cases.policy.version": this.deps.policy.policyVersion()
        },
        () => admitRun(run)
      )) as ReturnType<typeof admitRun>;
      if (admitted.event !== null) {
        const stored = await this.deps.journal.appendExpected(
          materialize(admitted.event, runId, this.deps),
          run.lastSequence
        );
        run.lastSequence = stored.sequence;
      }
      this.instruments.runsAdmitted.add(1, {
        "cases.run.id": runId,
        "cases.model.id": cmd.model
      });
      this.recordActiveGauge();
      return { status: "accepted", run, queued: false };
    }
    return { status: "accepted", run, queued: true };
  }

  /**
   * Begin streaming an admitted run (status admitted, lease held).
   * Journals run.started, then the inference event stream. The returned
   * promise resolves with the terminal status and the freed lease
   * promotes the next queued run (if any).
   *
   * G4c2: the whole lane is the `cases.run.execute` span (spec §Spans);
   * its duration feeds `cases_run_duration_seconds` and the terminal
   * status is a span attribute. Time comes from the ClockPort (never a
   * raw clock read).
   */
  async executeRun(runId: string): Promise<Run["status"]> {
    const run = this.requireRun(runId);
    const startedAt = Date.parse(this.deps.clock.now());

    return this.telemetry.tracer.runInSpan(
      "cases.run.execute",
      {
        "cases.run.id": runId,
        "cases.model.id": run.model,
        "cases.policy.version": run.policyVersion
      },
      async (span) => this.executeRunLane(run, startedAt, span)
    ) as Promise<Run["status"]>;
  }

  /** The execution lane body (span context is established by `executeRun`). */
  private async executeRunLane(
    run: Run,
    startedAt: number,
    span: TelemetrySpan
  ): Promise<Run["status"]> {
    const runId = run.id;
    const leaseId = this.deps.ids.newId("event");

    const started = startRun(run, leaseId, run.model);
    await this.journalTransition(run, started.event);

    const controller = new AbortController();
    this.aborters.set(runId, controller);
    let sequence = run.lastSequence;
    try {
      const messageId = this.deps.ids.newId("message");
      await this.journalEvent(run, sequence, "cases.message.started.v1", {
        messageId,
        role: "assistant"
      });
      sequence = run.lastSequence;

      let tokens = 0;
      const result = await this.deps.inference.stream(
        {
          model: run.model,
          userPrompt: run.userPrompt,
          temperature: run.temperature,
          maxOutputTokens: run.budget.maxOutputTokens,
          connectTimeoutMs: 5000,
          streamIdleTimeoutMs: 60000
        },
        (frame: InferenceFrame) => {
          if (frame.kind === "content") {
            void this.journalEvent(run, sequence, "cases.message.content-appended.v1", {
              messageId,
              text: frame.text
            });
          } else if (frame.kind === "usage") {
            tokens = frame.tokens;
          }
          // "done" frames are handled after stream() resolves.
        },
        controller.signal
      );

      await this.journalEvent(run, sequence, "cases.message.completed.v1", {
        messageId,
        finishReason: result.finishReason === "error" ? "error" : result.finishReason
      });
      if (result.finishReason === "error") {
        return await this.failRun(run, "inference-error", "inference stream ended with error");
      }
      await this.journalEvent(run, sequence, "cases.inference.usage-recorded.v1", {
        usage: { inputTokens: 0, outputTokens: tokens }
      });

      const completed = markCompleted(run);
      await this.journalTransition(run, completed.event);
      this.instruments.runsCompleted.add(1, {
        "cases.run.id": runId,
        "cases.model.id": run.model
      });
      await this.auditTerminalRun(run);
      return run.status;
    } catch (error) {
      // A cancellation in flight wins over any adapter error: the run
      // terminates as cancelled (spec §Cancellation), not failed.
      if (run.cancellationRequested) {
        const cancelled = markCancelled(run);
        await this.journalTransition(run, cancelled.event);
        this.instruments.runsCancelled.add(1, {
          "cases.run.id": runId,
          "cases.model.id": run.model
        });
        await this.auditTerminalRun(run);
        return run.status;
      }
      const errorCode = error instanceof RunDomainError ? error.name : "inference-unexpected";
      return await this.failRun(run, errorCode, safeSummary(error));
    } finally {
      await this.deps.leases.release(runId);
      this.aborters.delete(runId);
      // Terminal reached: the lane no longer counts as active, and the queue
      // may have shifted (promotion). Record both gauges at the steady state.
      span.setAttribute("cases.run.status", run.status);
      this.instruments.runDuration.record(
        Math.max(0, Date.parse(this.deps.clock.now()) - startedAt) / 1000,
        { "cases.run.id": runId, "cases.run.status": run.status, "cases.model.id": run.model }
      );
      this.recordActiveGauge();
      this.recordQueuedGauge();
      this.promoteNext();
    }
  }

  private readonly pending = new Set<Promise<Run["status"]>>();

  /**
   * Promote the oldest queued run into an admitted, executing run after a
   * lease frees. The promotion promise is tracked (no fire-and-forget);
   * drain() awaits all of them for deterministic shutdown and tests.
   */
  private promoteNext(): void {
    const next = this.queue.shift();
    if (next === undefined) {
      return;
    }
    const promotion = this.promote(next);
    this.pending.add(promotion);
    void promotion.finally(() => this.pending.delete(promotion));
  }

  private async promote(runId: string): Promise<Run["status"]> {
    const run = this.requireRun(runId);
    const acquired = await this.deps.leases.acquire(runId);
    if (!acquired) {
      // Still no capacity: put it back (cannot happen after a release, but
      // keep the invariant explicit rather than losing the run).
      this.queue.unshift(runId);
      return run.status;
    }
    const admitted = admitRun(run);
    if (admitted.event !== null) {
      const stored = await this.deps.journal.appendExpected(
        materialize(admitted.event, runId, this.deps),
        run.lastSequence
      );
      run.lastSequence = stored.sequence;
    }
    return this.executeRun(runId);
  }

  /**
   * Awaits in-flight promoted runs AND any still-queued runs until none
   * remain. Yields between rounds: promotion happens in the releasing
   * run's finally (a later microtask), so drain must not exit while the
   * queue still holds ids whose promotion has not been scheduled yet.
   */
  async drain(): Promise<void> {
    for (;;) {
      if (this.pending.size === 0 && this.queue.length === 0) {
        return;
      }
      if (this.pending.size > 0) {
        await Promise.all([...this.pending]);
      }
      // Let finally-blocks (lease release + promoteNext) run.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  /** POST /api/v1/runs/{runId}/cancel. Idempotent. */
  async cancelRun(runId: string): Promise<void> {
    const run = this.requireRun(runId);
    const transition = requestCancellation(run);
    if (transition.event !== null) {
      await this.journalTransition(run, transition.event);
    }
    // Signal the adapter; honouring it is the adapter's duty within the
    // committed grace period (spec §Cancellation).
    this.aborters.get(runId)?.abort();
  }

  /** Read model for GET /api/v1/runs (all runs, most recent first). */
  listRuns(): RunRecord[] {
    const live = [...this.runs.values()].map((run) => this.toRecord(run));
    // Restored (journal-rebuilt) terminal runs, excluding any id that now
    // has a live aggregate (a live run supersedes its restored record).
    const restored = [...this.restored.values()].filter((record) => !this.runs.has(record.id));
    const records = [...live, ...restored];
    return records.sort((a, b) => (a.requestedAt < b.requestedAt ? 1 : -1));
  }

  /** Read model for GET /api/v1/runs/{runId}. */
  getRunRecord(runId: string): RunRecord {
    const run = this.runs.get(runId);
    if (run !== undefined) {
      return this.toRecord(run);
    }
    const restored = this.restored.get(runId);
    if (restored !== undefined) {
      return restored;
    }
    throw new RunNotFoundError(runId);
  }

  private toRecord(run: Run): RunRecord {
    const queueIndex = this.queue.indexOf(run.id);
    return {
      id: run.id,
      threadId: run.threadId,
      status: run.status,
      model: run.model,
      policyVersion: run.policyVersion,
      requestedAt: run.requestedAt,
      terminalReason: run.terminalReason,
      queuePosition: queueIndex === -1 ? null : queueIndex + 1,
      constitutionVersion: run.constitutionVersion,
      constitutionDigest: run.constitutionDigest
    };
  }

  /** Durable event replay (GET /api/v1/runs/{runId}/events?after=). */
  async readEvents(runId: string, afterSequence = 0): Promise<StoredEvent[]> {
    // A restored (journal-rebuilt) run has no live aggregate but its events
    // are fully durable — replay must work for it too.
    const known = this.runs.has(runId) || this.restored.has(runId);
    if (!known) {
      throw new RunNotFoundError(runId);
    }
    const events = await this.deps.journal.read(runId, afterSequence);
    if (events.length === 0 && afterSequence === 0) {
      throw new RunNotFoundError(runId);
    }
    return events;
  }

  private requireRun(runId: string): Run {
    const run = this.runs.get(runId);
    if (run === undefined) {
      throw new RunNotFoundError(runId);
    }
    return run;
  }

  /**
   * Per-run append serialization: the journal enforces an expected
   * previous-sequence per run, and content frames arrive from the adapter
   * back-to-back, so appends for one run must be ordered. The tail chain
   * is dropped once no successor is pending (bounds the map).
   */
  private readonly appendChains = new Map<string, Promise<void>>();

  private async appendSerialized<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.appendChains.get(runId) ?? Promise.resolve();
    const task = prev.then(fn, fn);
    const tail = task.then(
      () => undefined,
      () => undefined
    );
    this.appendChains.set(runId, tail);
    try {
      return await task;
    } finally {
      if (this.appendChains.get(runId) === tail) {
        this.appendChains.delete(runId);
      }
    }
  }

  private async journalTransition(run: Run, event: RunEventDraft | null): Promise<void> {
    if (event === null) {
      return;
    }
    await this.appendSerialized(run.id, async () => {
      const stored = await this.deps.journal.appendExpected(
        materialize(event, run.id, this.deps),
        run.lastSequence
      );
      run.lastSequence = stored.sequence;
    });
  }

  private async journalEvent(
    run: Run,
    _sequenceBefore: number,
    type: DomainEventInput["type"],
    data: unknown
  ): Promise<void> {
    await this.appendSerialized(run.id, async () => {
      const stored = await this.deps.journal.appendExpected(
        {
          id: this.deps.ids.newId("event"),
          time: this.deps.clock.now(),
          type,
          subject: run.id,
          dataschema: `https://cases.dev/schemas/event-payloads.schema.json#${shapeFor(type)}`,
          correlationId: run.id,
          runId: run.id,
          policyVersion: run.policyVersion,
          data
        },
        run.lastSequence
      );
      run.lastSequence = stored.sequence;
    });
  }

  private async failRun(run: Run, errorCode: string, summary?: string): Promise<Run["status"]> {
    const failed = markFailed(run, errorCode, summary);
    await this.journalTransition(run, failed.event);
    this.instruments.runsFailed.add(1, {
      "cases.run.id": run.id,
      "cases.model.id": run.model
    });
    await this.auditTerminalRun(run);
    return run.status;
  }

  /**
   * S3* terminal audit (spec §S3*): once the terminal event is durable, a
   * separate application service inspects the run's full event history,
   * journals the findings + audit-completed marker, and raises algedonic
   * for critical findings (degrading readiness). The audit itself can
   * never un-terminate a run: the terminal event is already durable, and
   * any audit-lane failure is recorded as an algedonic
   * audit_journal_failure by the service (its own fallback), so the
   * orchestrator only guards against unexpected hook errors.
   */
  private async auditTerminalRun(run: Run): Promise<void> {
    const audit = this.deps.audit;
    if (audit === undefined) {
      return;
    }
    try {
      await audit.auditTerminal(run.id, {
        status: run.status,
        terminalReason: run.terminalReason
      });
    } catch (error) {
      // The service already raised audit_journal_failure on known journal
      // failures and re-threw; this only catches hook-level surprises.
      // One human-safe diagnostic line (the application layer has no
      // logger port; the message never carries raw reasoning or stacks).
      console.error(
        `[cases] terminal audit hook error for run ${run.id}: ${safeSummary(error) ?? "unknown"}`
      );
    }
  }
}

const SHAPES: Record<string, string> = {
  "cases.run.requested.v1": "runRequested",
  "cases.run.admitted.v1": "runAdmitted",
  "cases.run.rejected.v1": "runRejected",
  "cases.run.started.v1": "runStarted",
  "cases.inference.connected.v1": "inferenceConnected",
  "cases.message.started.v1": "messageStarted",
  "cases.message.content-appended.v1": "messageContentAppended",
  "cases.message.completed.v1": "messageCompleted",
  "cases.inference.usage-recorded.v1": "usageRecorded",
  "cases.inference.timing-recorded.v1": "timingRecorded",
  "cases.run.cancellation-requested.v1": "cancellationRequested",
  "cases.run.cancelled.v1": "runCancelled",
  "cases.run.completed.v1": "runCompleted",
  "cases.run.failed.v1": "runFailed"
};

function shapeFor(type: string): string {
  const shape = SHAPES[type];
  if (shape === undefined) {
    throw new RunDomainError(`no payload shape for event type ${type}`);
  }
  return shape;
}

/**
 * A human-safe one-line summary. Raw model reasoning MUST NOT be persisted
 * or displayed (coding rule) — only adapter error classes and messages.
 */
function safeSummary(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message.slice(0, 500);
  }
  return undefined;
}
