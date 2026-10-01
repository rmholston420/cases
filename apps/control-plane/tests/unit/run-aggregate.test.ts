import { describe, expect, it } from "vitest";
import {
  HARD_OUTPUT_MAXIMUM,
  RUN_LIMITS,
  admitRun,
  createRun,
  isTerminal,
  markCancelled,
  markCompleted,
  markFailed,
  requestCancellation,
  requestedEvent,
  startRun,
  validateRunRequest,
  RunDomainError,
  type Run
} from "../../src/slices/run/index.js";

function makeRun(
  overrides: Partial<{
    userPrompt: string;
    model: string;
    maxOutputTokens: number;
    temperature: number;
    id: string;
  }> = {}
): Run {
  return createRun({
    id: overrides.id ?? "11111111-1111-7111-8111-111111111111",
    threadId: null,
    userPrompt: overrides.userPrompt ?? "Explain this function.",
    model: overrides.model ?? "qwen3.8-27b-code",
    temperature: overrides.temperature ?? 0.2,
    maxOutputTokens: overrides.maxOutputTokens ?? 4096,
    policyVersion: "policy-2026-09-30",
    constitutionVersion: "1.0.0",
    constitutionDigest: `sha256:${"cd".repeat(32)}`,
    requestedAt: "2026-09-30T12:00:00.000Z"
  });
}

describe("run aggregate — creation and budgets", () => {
  it("creates a requested run with the default budget shape", () => {
    const run = makeRun();
    expect(run.status).toBe("requested");
    expect(run.terminalReason).toBeNull();
    expect(run.lastSequence).toBe(0);
    expect(run.budget).toEqual({
      maxWallTimeMs: 10 * 60 * 1000,
      maxInputTokens: 32768,
      maxOutputTokens: 4096,
      maxRetries: 0
    });
  });

  it("rejects empty prompts", () => {
    expect(() => makeRun({ userPrompt: "" })).toThrow(RunDomainError);
  });

  it("rejects oversized prompts (128 KiB limit)", () => {
    expect(() => makeRun({ userPrompt: "x".repeat(RUN_LIMITS.userMessageBytes + 1) })).toThrow(
      RunDomainError
    );
  });

  it("accepts prompts exactly at the limit", () => {
    const run = makeRun({ userPrompt: "x".repeat(RUN_LIMITS.userMessageBytes) });
    expect(run.status).toBe("requested");
  });

  it("rejects output budgets above the hard maximum", () => {
    expect(() => makeRun({ maxOutputTokens: HARD_OUTPUT_MAXIMUM + 1 })).toThrow(RunDomainError);
  });

  it("accepts the hard output maximum", () => {
    expect(() => validateRunRequest("p", "m", HARD_OUTPUT_MAXIMUM, 0.5)).not.toThrow();
  });

  it("rejects non-integer output budgets", () => {
    expect(() => makeRun({ maxOutputTokens: 4096.5 })).toThrow(RunDomainError);
  });

  it("rejects out-of-range temperatures", () => {
    expect(() => makeRun({ temperature: -0.1 })).toThrow(RunDomainError);
    expect(() => makeRun({ temperature: 2.5 })).toThrow(RunDomainError);
  });
});

describe("run aggregate — happy path", () => {
  it("requested → admitted → running → completed with journaled drafts", () => {
    const run = makeRun();
    const req = requestedEvent(run);
    expect(req.event?.type).toBe("cases.run.requested.v1");
    expect(req.event?.subject).toBe(run.id);
    expect(req.event?.correlationId).toBe(run.id);

    const admitted = admitRun(run);
    expect(admitted.status).toBe("admitted");
    expect(admitted.event?.type).toBe("cases.run.admitted.v1");
    expect(
      (admitted.event?.data as { admissionDecision: { status: string } }).admissionDecision.status
    ).toBe("admitted");

    const started = startRun(run, "lease-1", "qwen3.8-27b-code");
    expect(started.status).toBe("running");
    expect(started.event?.type).toBe("cases.run.started.v1");

    const completed = markCompleted(run);
    expect(completed.status).toBe("completed");
    expect(completed.event?.type).toBe("cases.run.completed.v1");
    expect(isTerminal(run)).toBe(true);
    expect(run.terminalReason).toBe("completed");
  });
});

describe("run aggregate — illegal transitions are rejected", () => {
  it("cannot admit an admitted run", () => {
    const run = makeRun();
    admitRun(run);
    expect(() => admitRun(run)).toThrow(RunDomainError);
  });

  it("cannot start a requested run", () => {
    const run = makeRun();
    expect(() => startRun(run, "lease", "m")).toThrow(RunDomainError);
  });

  it("cannot cancel a requested run (only admitted/running)", () => {
    const run = makeRun();
    expect(() => requestCancellation(run)).toThrow(RunDomainError);
  });

  it("cannot mark cancelled without a prior cancellation request", () => {
    const run = makeRun();
    admitRun(run);
    startRun(run, "lease", "m");
    expect(() => markCancelled(run)).toThrow(RunDomainError);
  });

  it("terminal states are absorbing", () => {
    const run = makeRun();
    admitRun(run);
    startRun(run, "lease", "m");
    markCompleted(run);
    expect(() => admitRun(run)).toThrow(RunDomainError);
    expect(() => markFailed(run, "E")).toThrow(RunDomainError);
    expect(() => markCancelled(run)).toThrow(RunDomainError);
  });

  it("failed may be reached from any non-terminal state", () => {
    const run = makeRun();
    const t = markFailed(run, "MODEL_UNAVAILABLE", "inference endpoint down");
    expect(t.event?.type).toBe("cases.run.failed.v1");
    const data = t.event?.data as { errorCode: string; safeSummary?: string };
    expect(data.errorCode).toBe("MODEL_UNAVAILABLE");
    expect(data.safeSummary).toBe("inference endpoint down");
    expect(run.terminalReason).toBe("failed");
  });
});

describe("run aggregate — cancellation state machine", () => {
  it("admitted → cancel-requested → running → cancelled", () => {
    const run = makeRun();
    admitRun(run);
    const req = requestCancellation(run);
    expect(req.event?.type).toBe("cases.run.cancellation-requested.v1");
    expect(run.cancellationRequested).toBe(true);

    const started = startRun(run, "lease", "m");
    expect(started.status).toBe("running");

    const cancelled = markCancelled(run);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.event?.type).toBe("cases.run.cancelled.v1");
    expect(run.terminalReason).toBe("cancelled");
  });

  it("cancellation is idempotent (repeat returns no event)", () => {
    const run = makeRun();
    admitRun(run);
    requestCancellation(run);
    const again = requestCancellation(run);
    expect(again.event).toBeNull();
    expect(again.status).toBe("admitted");
  });

  it("cancel-requested from a running run is allowed", () => {
    const run = makeRun();
    admitRun(run);
    startRun(run, "lease", "m");
    const req = requestCancellation(run);
    expect(req.event?.type).toBe("cases.run.cancellation-requested.v1");
    markCancelled(run);
    expect(run.status).toBe("cancelled");
  });
});

describe("run aggregate — event draft invariants", () => {
  it("drafts carry dataschema anchors for committed payload schemas", () => {
    const run = makeRun();
    const req = requestedEvent(run).event;
    expect(req?.dataschema).toBe(
      "https://cases.dev/schemas/event-payloads.schema.json#runRequested"
    );
    expect(admitRun(run).event?.dataschema).toBe(
      "https://cases.dev/schemas/event-payloads.schema.json#runAdmitted"
    );
  });

  it("mandate embeds budget and capabilities", () => {
    const run = makeRun({ maxOutputTokens: 1024 });
    const mandate = (
      requestedEvent(run).event?.data as {
        mandate: {
          maxOutputTokens?: number;
          requestedCapabilities: string[];
          budget: { maxOutputTokens: number };
        };
      }
    ).mandate;
    expect(mandate.budget.maxOutputTokens).toBe(1024);
    expect(mandate.requestedCapabilities).toEqual(["model.chat"]);
  });

  it("mandate records constitution version and digest (DoD governance)", () => {
    const run = makeRun();
    const mandate = (
      requestedEvent(run).event?.data as {
        mandate: {
          constitutionVersion?: string;
          constitutionDigest?: string;
        };
      }
    ).mandate;
    expect(mandate.constitutionVersion).toBe("1.0.0");
    expect(mandate.constitutionDigest).toBe(`sha256:${"cd".repeat(32)}`);
  });
});
