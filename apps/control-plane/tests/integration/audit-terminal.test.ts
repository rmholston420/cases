/**
 * G1c-4: the orchestrator's terminal path drives the S3* audit end-to-end.
 *
 * Real InMemoryJournal + real audit chain (RunAuditor →
 * AuditCompletionService → JournalAlgedonicRaiser → ReadinessRegistry) +
 * deterministic fakes for policy/leases/clock/ids/inference. Verifies the
 * spec's terminal-audit contract at the wiring level:
 *
 *   - every terminal transition (completed / cancelled / failed) is
 *     followed by audit-completed on the run's own lane;
 *   - store-level corruption (an event hash no longer validates) produces
 *     a critical finding → finding-raised + algedonic signal events AND
 *     readiness degradation (inference component → degraded);
 *   - the run's operational history is never mutated (check 15): the first
 *     9 events of a completed run are exactly the mandated operational
 *     sequence;
 *   - clean, failed, and cancelled runs audit as passed with no algedonic
 *     and readiness stays healthy.
 *
 * Note: the critical audit checks (3, 5, 6, 11, 12) guard against journal
 * corruption and policy bypass. An intact orchestrator + adapter cannot
 * produce them (that is the point of appendExpected and the adapter's
 * normalization — it journals only `{messageId, text}` and
 * `{inputTokens, outputTokens}`), so the critical path is exercised the
 * only way it can be reached in production: through a corrupted store.
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import type {
  DomainEventInput,
  EventJournalPort,
  StoredEvent
} from "@cases/event-journal";
import {
  ALGEDONIC_TRIGGERS_V1,
  allow,
  type AlgedonicSignal,
  type PolicyDecision
} from "../../src/slices/foundation/domain/policy.js";
import { READINESS_COMPONENTS } from "../../src/slices/foundation/domain/health.js";
import {
  ReadinessRegistry,
  type ReadinessProbe
} from "../../src/slices/foundation/adapters/readiness-registry.js";
import { JournalAlgedonicRaiser } from "../../src/slices/foundation/adapters/journal-algedonic-raiser.js";
import {
  AuditCompletionService,
  RunAuditor,
  RunOrchestrator,
  type CreateRunCommand,
  type InferenceFrame,
  type InferencePort,
  type InferenceRequest,
  type InferenceResult,
  type RunLeasePort,
  type TerminalAuditPort
} from "../../src/slices/run/index.js";
import {
  FixedClock,
  SequentialIdGenerator
} from "../../src/slices/foundation/ports/supporting.js";
import type { PolicyPort } from "../../src/slices/foundation/ports/governance.js";

const AUDIT_EVENT_TYPES = [
  "cases.audit.finding-raised.v1",
  "cases.audit.completed.v1",
  "cases.algedonic.signal-raised.v1"
] as const;

const OPERATIONAL_COMPLETION_SEQUENCE = [
  "cases.run.requested.v1",
  "cases.run.admitted.v1",
  "cases.run.started.v1",
  "cases.message.started.v1",
  "cases.message.content-appended.v1",
  "cases.message.content-appended.v1",
  "cases.message.completed.v1",
  "cases.inference.usage-recorded.v1",
  "cases.run.completed.v1"
] as const;

class FakePolicy implements PolicyPort {
  private readonly decision: PolicyDecision;
  constructor(decision: PolicyDecision = allow("model.chat", "constitution v1")) {
    this.decision = decision;
  }
  async evaluate(): Promise<PolicyDecision> {
    return this.decision;
  }
  policyVersion(): string {
    return "cases.dev/v1@1.0.0";
  }
  constitutionVersion(): string {
    return "1.0.0";
  }
  constitutionDigest(): `sha256:${string}` {
    return `sha256:${"ab".repeat(32)}`;
  }
}

class FakeLeases implements RunLeasePort {
  held: string[] = [];
  constructor(private readonly capacity = 2) {}
  async acquire(runId: string): Promise<boolean> {
    if (this.held.length >= this.capacity) return false;
    this.held.push(runId);
    return true;
  }
  async release(runId: string): Promise<void> {
    this.held = this.held.filter((id) => id !== runId);
  }
  async heldCount(): Promise<number> {
    return this.held.length;
  }
}

interface FakeInferenceOptions {
  readonly chunks?: string[];
  readonly tokens?: number;
  readonly failOnFrame?: number;
  readonly throwOnSignal?: boolean;
  readonly delayMs?: number;
}

class FakeInference implements InferencePort {
  constructor(private readonly opts: FakeInferenceOptions = {}) {}
  async stream(
    _request: InferenceRequest,
    onFrame: (frame: InferenceFrame) => void,
    signal: AbortSignal
  ): Promise<InferenceResult> {
    const chunks = this.opts.chunks ?? ["Hello", " world"];
    const tokens = this.opts.tokens ?? 2;
    let aborted = false;
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < chunks.length; i += 1) {
      await delay(this.opts.delayMs ?? 1);
      if (aborted && this.opts.throwOnSignal) throw new Error("aborted");
      if (this.opts.failOnFrame !== undefined && i === this.opts.failOnFrame) {
        throw new Error("stream-error");
      }
      const text = chunks[i];
      if (text === undefined) break;
      onFrame({ kind: "content", text });
      if (aborted && this.opts.throwOnSignal) throw new Error("aborted");
    }
    if (aborted && this.opts.throwOnSignal) throw new Error("aborted");
    onFrame({ kind: "usage", tokens });
    return { finishReason: "stop", fullText: chunks.join(""), tokensUsed: tokens };
  }
  async ping(): Promise<boolean> {
    return true;
  }
}

/**
 * Store-corruption stand-in: wraps a journal and, when one write of the
 * given type is seen, tampers with that event's stored `data`. The envelope
 * on disk then no longer matches its hash, so the chain check — which
 * recomputes each hash from the envelope and links them via `previousHash`
 * — diverges at the following event. Sequences stay contiguous, so ONLY the
 * hash-chain check (6, critical) fires: the "replay no longer validates"
 * failure mode the integrity checks exist for.
 */
class CorruptingJournal implements EventJournalPort {
  private corrupted = false;
  constructor(
    private readonly inner: InMemoryJournal,
    private readonly corruptType: string
  ) {}
  async append<T>(input: DomainEventInput<T>): Promise<StoredEvent<T>> {
    return this.inner.append(input);
  }
  async appendExpected<T>(
    input: DomainEventInput<T>,
    expected: number
  ): Promise<StoredEvent<T>> {
    // The orchestrator journals every event through appendExpected (not
    // append) — that is the path the corruption must intercept.
    const stored = await this.inner.appendExpected(input, expected);
    if (!this.corrupted && input.type === this.corruptType) {
      this.corrupted = true;
      const rows = this.inner.stored(input.runId);
      const target = rows[rows.length - 1];
      if (target === undefined) throw new Error("corruption target missing");
      const data = (target.data ?? {}) as Record<string, unknown>;
      (target as { data: unknown }).data = { ...data, __corrupted: true };
    }
    return stored;
  }
  async read(runId: string, afterSequence = 0): Promise<StoredEvent[]> {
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
  async appendIdempotent<T>(
    input: DomainEventInput<T> & { idempotencyKey: string }
  ): Promise<{ event: StoredEvent<T>; alreadyApplied: boolean }> {
    return this.inner.appendIdempotent(input);
  }
  async close(): Promise<void> {
    return this.inner.close();
  }
}

const CMD: CreateRunCommand = {
  threadId: null,
  userPrompt: "Say hello.",
  model: "qwen3.8-27b-code",
  temperature: 0.2,
  maxOutputTokens: 64
};

/** All-healthy component probes (the audit must be the only degradation source). */
function okProbes(): ReadinessProbe[] {
  return READINESS_COMPONENTS.map((name) => ({
    name,
    probe: async () => ({ state: "ok" as const })
  }));
}

interface AuditChainOptions {
  readonly inference?: InferencePort;
}

/**
 * Build the real audit chain around a clean inner journal. The audit
 * authority (auditor + completion + raiser) always reads/writes the inner
 * journal directly; the caller decides what the ORCHESTRATOR journals
 * through (usually `inner`, or a `CorruptingJournal` wrapper over it).
 */
function auditChain(options: AuditChainOptions = {}) {
  const inner = new InMemoryJournal();
  const clock = new FixedClock();
  const ids = new SequentialIdGenerator();
  const policy = new FakePolicy();
  const readiness = new ReadinessRegistry(okProbes());
  const algedonic = new JournalAlgedonicRaiser({
    journal: inner,
    readiness,
    clock,
    ids,
    degradedComponent: "inference",
    policyVersion: () => policy.policyVersion()
  });
  const audit: TerminalAuditPort = new AuditCompletionService({
    auditor: new RunAuditor({ journal: inner, clock }),
    journal: inner,
    algedonic,
    clock,
    ids,
    policyVersion: () => policy.policyVersion()
  });
  const deps: {
    journal: EventJournalPort;
    policy: PolicyPort;
    leases: FakeLeases;
    inference: InferencePort;
    clock: FixedClock;
    ids: SequentialIdGenerator;
    audit: TerminalAuditPort;
  } = {
    journal: inner,
    policy,
    leases: new FakeLeases(),
    inference: options.inference ?? new FakeInference(),
    clock,
    ids,
    audit
  };
  return { inner, readiness, deps };
}

describe("RunOrchestrator × S3* terminal audit (wiring)", () => {
  it("completes a clean run: audit-completed(passed) appended, operational history untouched, readiness healthy", async () => {
    const { inner, readiness, deps } = auditChain();
    const orch = new RunOrchestrator(deps as never);

    const created = await orch.createRun(CMD);
    const runId = created.status === "accepted" ? created.run.id : "";
    expect(await orch.executeRun(runId)).toBe("completed");

    const events = await inner.read(runId);
    // Check 15 at the wiring level: the operational prefix is EXACTLY the
    // mandated sequence — nothing reordered, rewritten, or dropped.
    expect(events.slice(0, 9).map((e) => e.type)).toEqual([
      ...OPERATIONAL_COMPLETION_SEQUENCE
    ]);
    // The audit appended exactly one new event: completed(passed).
    const auditEvents = events.filter((e) =>
      (AUDIT_EVENT_TYPES as readonly string[]).includes(e.type)
    );
    expect(auditEvents.map((e) => e.type)).toEqual(["cases.audit.completed.v1"]);
    expect(auditEvents[0]?.data).toMatchObject({ outcome: "passed" });
    // No findings were raised for a clean run.
    expect(events.filter((e) => e.type === "cases.audit.finding-raised.v1")).toEqual([]);
    // Readiness stayed healthy — nothing degraded it.
    const components = await readiness.components();
    expect(components.map((c) => c.state)).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("flags a corrupted store: critical hash-chain finding → finding-raised + algedonic + readiness degraded", async () => {
    const { inner, readiness, deps } = auditChain();
    const wrapped = new CorruptingJournal(inner, "cases.message.content-appended.v1");
    deps.journal = wrapped; // the orchestrator journals through the wrapper
    const orch = new RunOrchestrator(deps as never);

    const created = await orch.createRun(CMD);
    const runId = created.status === "accepted" ? created.run.id : "";
    // The corruption is invisible to execution — the run still completes.
    expect(await orch.executeRun(runId)).toBe("completed");

    const events = await inner.read(runId);
    // Operational history still complete (the corruption is in the HASH,
    // not the envelope) — check 15 holds.
    expect(events.slice(0, 9).map((e) => e.type)).toEqual([
      ...OPERATIONAL_COMPLETION_SEQUENCE
    ]);

    // Exactly one critical finding (hash-chain break): the audit chain
    // journaled it, recorded the failed outcome, and raised the signal.
    const auditEvents = events.filter((e) =>
      (AUDIT_EVENT_TYPES as readonly string[]).includes(e.type)
    );
    expect(auditEvents.map((e) => e.type)).toEqual([
      "cases.audit.finding-raised.v1",
      "cases.audit.completed.v1",
      "cases.algedonic.signal-raised.v1"
    ]);
    expect(auditEvents[0]?.data).toMatchObject({
      severity: "critical",
      code: "hash-chain-break"
    });
    expect(auditEvents[1]?.data).toMatchObject({ outcome: "failed" });
    const sigEvent = auditEvents[2];
    const sig = sigEvent?.data as unknown as AlgedonicSignal;
    expect(sig.trigger).toBe("event_sequence_corruption");
    expect(ALGEDONIC_TRIGGERS_V1).toContain(sig.trigger);
    expect(sig.severity).toBe("critical");
    // runId is an ENVELOPE field (co-replayable on the run lane), not in data.
    expect(sigEvent?.runId).toBe(runId);
    expect(sigEvent?.subject).toBe(runId);

    // Readiness degraded exactly on the inference component.
    const components = await readiness.components();
    expect(components.map((c) => ({ name: c.name, state: c.state }))).toEqual([
      { name: "database", state: "ok" },
      { name: "migrations", state: "ok" },
      { name: "constitution", state: "ok" },
      { name: "inference", state: "degraded" }
    ]);
    expect(components[3]?.detail).toContain("event_sequence_corruption");
  });

  it("fails a run (adapter error): audit-completed(passed) on the failure lane, no algedonic", async () => {
    const { inner, readiness, deps } = auditChain({
      inference: new FakeInference({ failOnFrame: 1 })
    });
    const orch = new RunOrchestrator(deps as never);

    const created = await orch.createRun(CMD);
    const runId = created.status === "accepted" ? created.run.id : "";
    expect(await orch.executeRun(runId)).toBe("failed");

    const events = await inner.read(runId);
    // requested, admitted, started, msg.started, content×1, failed — then
    // the audit appended the completed marker.
    expect(events.at(-2)?.type).toBe("cases.run.failed.v1");
    expect(events.at(-1)?.type).toBe("cases.audit.completed.v1");
    const auditEvents = events.filter((e) =>
      (AUDIT_EVENT_TYPES as readonly string[]).includes(e.type)
    );
    // The failure lane is structurally sound (1 terminal, contiguous,
    // chain valid, checks pass) → passed outcome, no findings, no algedonic.
    expect(auditEvents.map((e) => e.type)).toEqual(["cases.audit.completed.v1"]);
    expect(auditEvents[0]?.data).toMatchObject({ outcome: "passed" });
    const components = await readiness.components();
    expect(components.map((c) => c.state)).toEqual(["ok", "ok", "ok", "ok"]);
  });

  it("cancels an in-flight run: audit-completed(passed) after run.cancelled, no algedonic", async () => {
    const { inner, readiness, deps } = auditChain({
      inference: new FakeInference({
        chunks: ["a", "b", "c", "d"],
        throwOnSignal: true,
        delayMs: 15
      })
    });
    const orch = new RunOrchestrator(deps as never);

    const created = await orch.createRun(CMD);
    const runId = created.status === "accepted" ? created.run.id : "";
    const executing = orch.executeRun(runId);
    await new Promise((r) => setTimeout(r, 20));
    await orch.cancelRun(runId);
    expect(await executing).toBe("cancelled");

    const events = await inner.read(runId);
    const types = events.map((e) => e.type);
    // The cancellation order is intact and the audit is last.
    expect(types.indexOf("cases.run.cancellation-requested.v1")).toBeLessThan(
      types.indexOf("cases.run.cancelled.v1")
    );
    expect(types.at(-1)).toBe("cases.audit.completed.v1");
    const auditEvents = events.filter((e) =>
      (AUDIT_EVENT_TYPES as readonly string[]).includes(e.type)
    );
    // A cancelled run with an open (uncompleted) message is fine: check 8
    // only flags completed-without-started. Passed, no algedonic.
    expect(auditEvents.map((e) => e.type)).toEqual(["cases.audit.completed.v1"]);
    expect(auditEvents[0]?.data).toMatchObject({ outcome: "passed" });
    expect(events.filter((e) => e.type === "cases.algedonic.signal-raised.v1")).toEqual([]);
    const components = await readiness.components();
    expect(components.map((c) => c.state)).toEqual(["ok", "ok", "ok", "ok"]);
  });
});
