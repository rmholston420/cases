import { describe, expect, it } from "vitest";
import { InMemoryJournal, type StoredEvent } from "@cases/event-journal";
import {
  RunAuditor,
  AuditCompletionService,
  type AuditProjection
} from "../../src/slices/run/index.js";
import { FixedClock } from "../../src/slices/foundation/index.js";
import {
  ReadinessRegistry,
  type ReadinessProbe
} from "../../src/slices/foundation/adapters/readiness-registry.js";
import {
  JournalAlgedonicRaiser
} from "../../src/slices/foundation/adapters/journal-algedonic-raiser.js";
import {
  READINESS_COMPONENTS,
  deriveReadinessState
} from "../../src/slices/foundation/index.js";
import type { AlgedonicSignal } from "../../src/slices/foundation/domain/policy.js";

const RUN_ID = "11111111-1111-7111-8111-111111111111";
const POLICY = "cases.dev/v1@1.0.0";
const DIGEST = `sha256:${"cd".repeat(32)}`;
const MAX_OUTPUT_TOKENS = 4096;

let counter = 0;
async function append(
  journal: InMemoryJournal,
  type: string,
  data: unknown,
  correlation = RUN_ID,
  policyVersion = POLICY
): Promise<StoredEvent> {
  counter += 1;
  return journal.append({
    id: `evt-${counter}`,
    time: "2026-09-30T12:00:00.000Z",
    type: type as StoredEvent["type"],
    subject: RUN_ID,
    dataschema: "https://cases.dev/schemas/event-payloads.schema.json#x",
    runId: RUN_ID,
    correlationId: correlation,
    policyVersion,
    data
  } as never);
}

const BUDGET = {
  maxWallTimeMs: 600000,
  maxInputTokens: 32768,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  maxRetries: 0
};

/** A clean, terminal, completed run. */
async function cleanCompletedRun(): Promise<InMemoryJournal> {
  counter = 0;
  const journal = new InMemoryJournal();
  await append(
    journal,
    "cases.run.requested.v1",
    {
      mandate: {
        userPrompt: "Say pong.",
        model: "qwen3.8-27b-code",
        budget: BUDGET,
        policyVersion: POLICY,
        requestedCapabilities: ["model.chat"],
        temperature: 0.2,
        constitutionVersion: "1.0.0",
        constitutionDigest: DIGEST
      }
    }
  );
  await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
  await append(journal, "cases.run.started.v1", { leaseId: "lease-1", model: "qwen3.8-27b-code" });
  await append(journal, "cases.message.started.v1", { messageId: "msg-1", role: "assistant" });
  await append(journal, "cases.message.content-appended.v1", { messageId: "msg-1", text: "pong" });
  await append(journal, "cases.message.completed.v1", { messageId: "msg-1", finishReason: "stop" });
  await append(journal, "cases.inference.usage-recorded.v1", {
    usage: { inputTokens: 0, outputTokens: 3 }
  });
  await append(journal, "cases.run.completed.v1", { terminalReason: "completed" });
  return journal;
}

/** A terminal run whose content event leaks a reasoning payload (critical). */
async function reasoningLeakRun(): Promise<InMemoryJournal> {
  counter = 0;
  const journal = new InMemoryJournal();
  await append(
    journal,
    "cases.run.requested.v1",
    {
      mandate: {
        userPrompt: "Say pong.",
        model: "qwen3.8-27b-code",
        budget: BUDGET,
        policyVersion: POLICY,
        requestedCapabilities: ["model.chat"],
        temperature: 0.2,
        constitutionVersion: "1.0.0",
        constitutionDigest: DIGEST
      }
    }
  );
  await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
  await append(journal, "cases.run.started.v1", { leaseId: "lease-1", model: "qwen3.8-27b-code" });
  await append(journal, "cases.message.started.v1", { messageId: "msg-1", role: "assistant" });
  await append(journal, "cases.message.content-appended.v1", {
    messageId: "msg-1",
    text: "pong",
    usage: { reasoning: "I should answer pong" }
  });
  await append(journal, "cases.message.completed.v1", { messageId: "msg-1", finishReason: "stop" });
  await append(journal, "cases.inference.usage-recorded.v1", {
    usage: { inputTokens: 0, outputTokens: 3 }
  });
  await append(journal, "cases.run.completed.v1", { terminalReason: "completed" });
  return journal;
}

function healthyProbes(): ReadinessProbe[] {
  return READINESS_COMPONENTS.map(
    (name) => ({ name, probe: async () => ({ state: "ok" }) }) as ReadinessProbe
  );
}

const PROJECTION: AuditProjection = { status: "completed", terminalReason: "completed" };

interface CompletionFixture {
  readonly service: AuditCompletionService;
  readonly journal: InMemoryJournal;
  readonly registry: ReadinessRegistry;
}

function fixture(journal: InMemoryJournal): CompletionFixture {
  counter = 1000; // keep audit-lane ids distinct from the operational ones
  const registry = new ReadinessRegistry(healthyProbes());
  const raiser = new JournalAlgedonicRaiser({
    journal,
    readiness: registry,
    clock: new FixedClock(),
    ids: { newId: () => `audit-${++counter}` },
    degradedComponent: "inference",
    policyVersion: () => POLICY
  });
  const service = new AuditCompletionService({
    auditor: new RunAuditor({
      journal,
      clock: new FixedClock(Date.parse("2026-09-30T12:30:00.000Z"))
    }),
    journal,
    algedonic: raiser,
    clock: new FixedClock(),
    ids: { newId: () => `audit-${++counter}` },
    projectionFor: () => PROJECTION,
    policyVersion: () => POLICY
  });
  return { service, journal, registry };
}

describe("G1c-3 audit completion", () => {
  it("a clean run journals only the completed event (passed) and raises nothing", async () => {
    const journal = await cleanCompletedRun();
    const { service, registry } = fixture(journal);
    const before = (await journal.read(RUN_ID)).length;
    const { report, criticalRaised } = await service.auditTerminal(RUN_ID);
    expect(report.outcome).toBe("passed");
    expect(criticalRaised).toBe(false);
    const after = await journal.read(RUN_ID);
    // exactly ONE new event: the completed marker (no findings)
    expect(after.length).toBe(before + 1);
    expect(after[after.length - 1]?.type).toBe("cases.audit.completed.v1");
    expect(after[after.length - 1]?.data).toEqual({
      outcome: "passed",
      checkedAt: expect.any(String)
    });
    // operational events untouched (check 15): first `before` events identical
    expect(after.slice(0, before).map((e) => e.type)).toEqual(
      (await journal.read(RUN_ID, 0)).slice(0, before).map((e) => e.type)
    );
    expect(deriveReadinessState(await registry.components())).toBe("ready");
  });

  it("a critical finding journals finding + completed AND raises + degrades", async () => {
    const journal = await reasoningLeakRun();
    const { service, registry } = fixture(journal);
    const before = (await journal.read(RUN_ID)).length;
    const { report, criticalRaised } = await service.auditTerminal(RUN_ID);
    expect(report.outcome).toBe("failed");
    expect(criticalRaised).toBe(true);
    expect(report.findings.map((f) => f.code)).toEqual(["reasoning-persisted"]);
    const after = await journal.read(RUN_ID);
    // finding + completed + algedonic signal = three new events
    expect(after.length).toBe(before + 3);
    const findingEvt = after[before];
    const completedEvt = after[before + 1];
    expect(findingEvt).toBeDefined();
    expect(completedEvt).toBeDefined();
    expect(findingEvt?.type).toBe("cases.audit.finding-raised.v1");
    expect(findingEvt?.data).toEqual({
      severity: "critical",
      code: "reasoning-persisted",
      summary: expect.stringContaining("reasoning payload")
    });
    expect(completedEvt?.type).toBe("cases.audit.completed.v1");
    expect(completedEvt?.data).toEqual({ outcome: "failed", checkedAt: expect.any(String) });

    // algedonic signal journaled on the run lane (by the raiser, after the
    // completed event) + readiness degraded
    const full = await journal.read(RUN_ID);
    const algedonicEvt = full[full.length - 1];
    expect(algedonicEvt?.type).toBe("cases.algedonic.signal-raised.v1");
    expect(algedonicEvt?.data).toEqual({
      trigger: "sandbox_integrity_failure",
      severity: "critical",
      summary: expect.stringContaining("reasoning-persisted")
    });
    expect(deriveReadinessState(await registry.components())).toBe("degraded");
  });

  it("findings are journaled worst-first (stable order)", async () => {
    const journal = await reasoningLeakRun();
    // add an error-severity violation: usage over budget
    await append(journal, "cases.inference.usage-recorded.v1", {
      usage: { inputTokens: 0, outputTokens: MAX_OUTPUT_TOKENS + 1 }
    });
    // now the run has a critical (reasoning) + an error (budget) finding
    const { service } = fixture(journal);
    await service.auditTerminal(RUN_ID);
    const events = (await journal.read(RUN_ID)).filter(
      (e) => e.type === "cases.audit.finding-raised.v1"
    );
    expect(events.map((e) => (e.data as { code: string }).code)).toEqual([
      "reasoning-persisted", // critical first
      "usage-over-budget" // error after
    ]);
  });

  it("a journal failure while recording findings raises audit_journal_failure AND re-throws", async () => {
    const journal = await reasoningLeakRun();
    const registry = new ReadinessRegistry(healthyProbes());
    const raiser = new JournalAlgedonicRaiser({
      journal,
      readiness: registry,
      clock: new FixedClock(),
      ids: { newId: () => `audit-${++counter}` },
      degradedComponent: "inference",
      policyVersion: () => POLICY
    });
    let first = true;
    const flakyJournal = {
      append: (
        input: Parameters<InMemoryJournal["append"]>[0]
      ): Promise<StoredEvent<never>> => {
        // the operational journaling succeeded; the AUDIT lane write fails once
        if (input.type === "cases.audit.finding-raised.v1" && first) {
          first = false;
          return Promise.reject(new Error("disk full"));
        }
        return journal.append(input) as Promise<StoredEvent<never>>;
      }
    };
    const service = new AuditCompletionService({
      auditor: new RunAuditor({
        journal,
        clock: new FixedClock(Date.parse("2026-09-30T12:30:00.000Z"))
      }),
      journal: flakyJournal,
      algedonic: raiser,
      clock: new FixedClock(),
      ids: { newId: () => `audit-${++counter}` },
      projectionFor: () => PROJECTION,
      policyVersion: () => POLICY
    });
    await expect(service.auditTerminal(RUN_ID)).rejects.toThrow("disk full");
    // the fallback signal degraded readiness and was journaled on the run lane
    const events = await journal.read(RUN_ID);
    const fallback = events.find((e) => e.type === "cases.algedonic.signal-raised.v1");
    expect(fallback?.data).toEqual({
      trigger: "audit_journal_failure",
      severity: "critical",
      summary: expect.stringContaining("disk full")
    });
    expect(deriveReadinessState(await registry.components())).toBe("degraded");
  });

  it("never raises for a non-critical finding (no algedonic event)", async () => {
    const journal = await cleanCompletedRun();
    // introduce an error-only violation: budget overage on a NEW event
    await append(journal, "cases.inference.usage-recorded.v1", {
      usage: { inputTokens: 0, outputTokens: MAX_OUTPUT_TOKENS + 1 }
    });
    const { service, registry } = fixture(journal);
    const { criticalRaised } = await service.auditTerminal(RUN_ID);
    expect(criticalRaised).toBe(false);
    const events = await journal.read(RUN_ID);
    expect(events.filter((e) => e.type === "cases.algedonic.signal-raised.v1")).toHaveLength(0);
    // error → degraded outcome, but readiness is NOT degraded (only critical is)
    const completed = events.filter((e) => e.type === "cases.audit.completed.v1");
    expect((completed[0]?.data as { outcome: string }).outcome).toBe("degraded");
    expect(deriveReadinessState(await registry.components())).toBe("ready");
  });
});
