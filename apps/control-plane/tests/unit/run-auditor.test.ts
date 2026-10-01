import { describe, expect, it } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import {
  outcomeFor,
  RunAuditor,
  type AuditProjection
} from "../../src/slices/run/index.js";
import { FixedClock } from "../../src/slices/foundation/index.js";
import type { StoredEvent } from "@cases/event-journal";

const RUN_ID = "11111111-1111-7111-8111-111111111111";
const POLICY = "cases.dev/v1@1.0.0";
const DIGEST = `sha256:${"cd".repeat(32)}`;
const MAX_OUTPUT_TOKENS = 4096;

/** Journal one run event with the committed envelope fields. */
async function append(
  journal: InMemoryJournal,
  type: string,
  data: unknown,
  correlation = RUN_ID,
  policyVersion = POLICY
): Promise<StoredEvent> {
  return journal.append({
    id: `evt-${Math.random().toString(16).slice(2)}`,
    time: "2026-09-30T12:00:00.000Z",
    type: type as StoredEvent["type"],
    subject: RUN_ID,
    dataschema: `https://cases.dev/schemas/event-payloads.schema.json#x`,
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

function auditor(journal: InMemoryJournal): RunAuditor {
  return new RunAuditor({
    journal,
    clock: new FixedClock(Date.parse("2026-09-30T12:30:00.000Z"))
  });
}

/** A journal stub returning a fixed (possibly tampered) event list. */
function staticJournal(events: StoredEvent[]): InMemoryJournal {
  const real = new InMemoryJournal();
  return {
    ...real,
    async read(): Promise<StoredEvent[]> {
      return events;
    }
  } as unknown as InMemoryJournal;
}

describe("RunAuditor — Slice 1 checks", () => {
  it("a clean completed run passes with no findings", async () => {
    const journal = await cleanCompletedRun();
    const report = await auditor(journal).inspectRun(RUN_ID, {
      status: "completed",
      terminalReason: "completed"
    });
    expect(report.findings).toEqual([]);
    expect(report.outcome).toBe("passed");
    expect(report.checkedAt).toBe("2026-09-30T12:30:00.000Z");
  });

  it("flags a started run with no requested event (check 1)", async () => {
    const journal = new InMemoryJournal();
    await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
    await append(journal, "cases.run.started.v1", { leaseId: "l" });
    await append(journal, "cases.run.completed.v1", { terminalReason: "completed" });
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(report.findings.some((f) => f.code === "requested-count")).toBe(true);
    expect(report.outcome).toBe("degraded");
  });

  it("flags a rejected run that started (check 3, critical)", async () => {
    const journal = new InMemoryJournal();
    await append(journal, "cases.run.rejected.v1", { reason: "denied" });
    await append(journal, "cases.run.started.v1", { leaseId: "l" });
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(
      report.findings.some((f) => f.code === "rejected-run-started" && f.severity === "critical")
    ).toBe(true);
    expect(report.outcome).toBe("failed");
  });

  it("flags a started run with zero terminal events (check 4)", async () => {
    const journal = await cleanCompletedRun();
    const events = (await journal.read(RUN_ID)).filter(
      (e) => e.type !== "cases.run.completed.v1"
    );
    const report = await auditor(staticJournal(events)).inspectRun(RUN_ID, {
      status: "running",
      terminalReason: null
    });
    expect(report.findings.some((f) => f.code === "terminal-count")).toBe(true);
  });

  it("flags a sequence gap (check 5, critical)", async () => {
    const journal = await cleanCompletedRun();
    const events = (await journal.read(RUN_ID)).filter((e) => e.sequence !== 3);
    const report = await auditor(staticJournal(events)).inspectRun(RUN_ID);
    expect(
      report.findings.some((f) => f.code === "sequence-gap" && f.severity === "critical")
    ).toBe(true);
    expect(report.outcome).toBe("failed");
  });

  it("flags a broken hash chain (check 6, critical)", async () => {
    const journal = await cleanCompletedRun();
    const events = (await journal.read(RUN_ID)).map((e, i) =>
      i === 2 ? { ...e, previousHash: "deadbeef" } : e
    );
    const report = await auditor(staticJournal(events as StoredEvent[])).inspectRun(RUN_ID);
    expect(
      report.findings.some((f) => f.code === "hash-chain-break" && f.severity === "critical")
    ).toBe(true);
    expect(report.outcome).toBe("failed");
  });

  it("flags projection disagreement with the terminal event (check 7)", async () => {
    const journal = await cleanCompletedRun();
    const report = await auditor(journal).inspectRun(RUN_ID, {
      status: "failed",
      terminalReason: "failed"
    });
    expect(report.findings.some((f) => f.code === "projection-mismatch")).toBe(true);
  });

  it("flags a completed message with no start (check 8)", async () => {
    const journal = new InMemoryJournal();
    await append(
      journal,
      "cases.run.requested.v1",
      {
        mandate: {
          userPrompt: "x",
          model: "m",
          budget: BUDGET,
          policyVersion: POLICY,
          requestedCapabilities: ["model.chat"],
          constitutionDigest: DIGEST
        }
      }
    );
    await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
    await append(journal, "cases.run.started.v1", { leaseId: "l" });
    await append(journal, "cases.message.completed.v1", { messageId: "orphan", finishReason: "stop" });
    await append(journal, "cases.run.completed.v1", { terminalReason: "completed" });
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(report.findings.some((f) => f.code === "message-pairing")).toBe(true);
  });

  it("flags cancelled without a preceding cancellation request (check 9)", async () => {
    const journal = new InMemoryJournal();
    await append(
      journal,
      "cases.run.requested.v1",
      {
        mandate: {
          userPrompt: "x",
          model: "m",
          budget: BUDGET,
          policyVersion: POLICY,
          requestedCapabilities: ["model.chat"],
          constitutionDigest: DIGEST
        }
      }
    );
    await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
    await append(journal, "cases.run.started.v1", { leaseId: "l" });
    await append(journal, "cases.run.cancelled.v1", { terminalReason: "cancelled" });
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(report.findings.some((f) => f.code === "cancellation-order")).toBe(true);
  });

  it("flags usage exceeding the admitted budget (check 10)", async () => {
    const journal = new InMemoryJournal();
    await append(
      journal,
      "cases.run.requested.v1",
      {
        mandate: {
          userPrompt: "x",
          model: "m",
          budget: { ...BUDGET, maxOutputTokens: 100 },
          policyVersion: POLICY,
          requestedCapabilities: ["model.chat"],
          constitutionDigest: DIGEST
        }
      }
    );
    await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
    await append(journal, "cases.run.started.v1", { leaseId: "l" });
    await append(journal, "cases.message.started.v1", { messageId: "m1", role: "assistant" });
    await append(journal, "cases.message.completed.v1", { messageId: "m1", finishReason: "length" });
    await append(journal, "cases.inference.usage-recorded.v1", {
      usage: { inputTokens: 0, outputTokens: 150 }
    });
    await append(journal, "cases.run.completed.v1", { terminalReason: "completed" });
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(report.findings.some((f) => f.code === "usage-over-budget")).toBe(true);
  });

  it("flags a persisted reasoning payload (check 11, critical)", async () => {
    const journal = new InMemoryJournal();
    await append(
      journal,
      "cases.run.requested.v1",
      {
        mandate: {
          userPrompt: "x",
          model: "m",
          budget: BUDGET,
          policyVersion: POLICY,
          requestedCapabilities: ["model.chat"],
          constitutionDigest: DIGEST
        }
      }
    );
    await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } });
    await append(journal, "cases.run.started.v1", { leaseId: "l" });
    await append(journal, "cases.inference.usage-recorded.v1", {
      usage: { inputTokens: 0, outputTokens: 1, reasoning: "I should say..." }
    });
    await append(journal, "cases.run.completed.v1", { terminalReason: "completed" });
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(
      report.findings.some((f) => f.code === "reasoning-persisted" && f.severity === "critical")
    ).toBe(true);
    expect(report.outcome).toBe("failed");
  });

  it("flags a policy-version mismatch across events (check 12)", async () => {
    const journal = await cleanCompletedRun();
    const events = (await journal.read(RUN_ID)).map((e, i) =>
      i === 4 ? { ...e, policyVersion: "cases.dev/v1@9.9.9" } : e
    );
    const report = await auditor(staticJournal(events as StoredEvent[])).inspectRun(RUN_ID);
    expect(report.findings.some((f) => f.code === "policy-version-mismatch")).toBe(true);
  });

  it("flags a missing correlation id (check 13)", async () => {
    const journal = new InMemoryJournal();
    await append(journal, "cases.run.requested.v1", { mandate: { userPrompt: "x" } }, "wrong-correlation");
    await append(journal, "cases.run.admitted.v1", { admissionDecision: { status: "admitted" } }, "wrong-correlation");
    await append(journal, "cases.run.started.v1", { leaseId: "l" }, "wrong-correlation");
    await append(journal, "cases.run.completed.v1", { terminalReason: "completed" }, "wrong-correlation");
    const report = await auditor(journal).inspectRun(RUN_ID);
    expect(report.findings.some((f) => f.code === "missing-correlation")).toBe(true);
  });

  it("outcomeFor maps severities per the spec table", () => {
    expect(outcomeFor([])).toBe("passed");
    expect(outcomeFor([{ severity: "info", code: "requested-count", summary: "s" }])).toBe("passed");
    expect(outcomeFor([{ severity: "warning", code: "requested-count", summary: "s" }])).toBe("passed");
    expect(outcomeFor([{ severity: "error", code: "requested-count", summary: "s" }])).toBe("degraded");
    expect(outcomeFor([{ severity: "critical", code: "requested-count", summary: "s" }])).toBe("failed");
  });
});
