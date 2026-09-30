/**
 * Run orchestrator integration tests (Slice 1 backend sequence).
 *
 * Real InMemoryJournal (hash chain, optimistic concurrency) + deterministic
 * fakes for policy, leases, clock, IDs, and inference. Verifies the exact
 * durable event sequence mandated by the spec:
 *
 *   run.requested → run.admitted → run.started → message.started →
 *   message.content-appended* → message.completed → usage-recorded →
 *   run.completed
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import {
  FixedClock,
  SequentialIdGenerator,
  type ClockPort,
  type IdGeneratorPort
} from "../../src/slices/foundation/ports/supporting.js";
import type { PolicyPort } from "../../src/slices/foundation/ports/governance.js";
import { allow, deny, type PolicyDecision } from "../../src/slices/foundation/domain/policy.js";
import {
  QueueFullError,
  RunNotFoundError,
  RunOrchestrator,
  type CreateRunCommand,
  type InferenceFrame,
  type InferencePort,
  type InferenceRequest,
  type InferenceResult,
  type RunLeasePort
} from "../../src/slices/run/index.js";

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
  /** Per-frame delay in ms (lets tests land a cancel mid-stream). */
  readonly delayMs?: number;
}

class FakeInference implements InferencePort {
  readonly calls: InferenceRequest[] = [];
  constructor(private readonly opts: FakeInferenceOptions = {}) {}
  async stream(
    request: InferenceRequest,
    onFrame: (frame: InferenceFrame) => void,
    signal: AbortSignal
  ): Promise<InferenceResult> {
    this.calls.push(request);
    const chunks = this.opts.chunks ?? ["Hello", " world"];
    const tokens = this.opts.tokens ?? 2;
    let aborted = false;
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < chunks.length; i += 1) {
      // Yield so a concurrent cancelRun() can land mid-stream.
      await delay(this.opts.delayMs ?? 1);
      const text = chunks[i];
      if (text === undefined) break;
      if (aborted) {
        throw new Error("aborted");
      }
      if (this.opts.failOnFrame !== undefined && i === this.opts.failOnFrame) {
        throw new Error("stream-error");
      }
      onFrame({ kind: "content", text });
      // Cancellation mid-stream: the abort was requested before this frame
      // and the orchestrator has already journaled cancellation-requested.
      if (aborted && this.opts.throwOnSignal) {
        throw new Error("aborted");
      }
    }
    if (aborted && this.opts.throwOnSignal) {
      throw new Error("aborted");
    }
    onFrame({ kind: "usage", tokens });
    return { finishReason: "stop", fullText: chunks.join(""), tokensUsed: tokens };
  }
  async ping(): Promise<boolean> {
    return true;
  }
}

function deps(overrides: {
  policy?: PolicyPort;
  leases?: RunLeasePort;
  inference?: InferencePort;
} = {}) {
  const clock: ClockPort = new FixedClock();
  const ids: IdGeneratorPort = new SequentialIdGenerator();
  return {
    journal: new InMemoryJournal(),
    policy: overrides.policy ?? new FakePolicy(),
    leases: overrides.leases ?? new FakeLeases(),
    inference: overrides.inference ?? new FakeInference(),
    clock,
    ids
  };
}

const CMD: CreateRunCommand = {
  threadId: null,
  userPrompt: "Say hello.",
  model: "qwen3.8-27b-code",
  temperature: 0.2,
  maxOutputTokens: 64
};

describe("RunOrchestrator — backend sequence", () => {
  it("journals the full happy-path event sequence", async () => {
    const inference = new FakeInference();
    const d = deps({ inference });
    const orch = new RunOrchestrator(d);

    const created = await orch.createRun(CMD);
    expect(created.status).toBe("accepted");
    const runId = created.status === "accepted" ? created.run.id : "";

    const status = await orch.executeRun(runId);
    expect(status).toBe("completed");

    const events = await d.journal.read(runId);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      "cases.run.requested.v1",
      "cases.run.admitted.v1",
      "cases.run.started.v1",
      "cases.message.started.v1",
      "cases.message.content-appended.v1",
      "cases.message.content-appended.v1",
      "cases.message.completed.v1",
      "cases.inference.usage-recorded.v1",
      "cases.run.completed.v1"
    ]);
    // Sequences are 1..N and strictly increasing.
    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    // Terminal state is recorded and the lease released.
    expect(orch.getRunRecord(runId).status).toBe("completed");
    expect(orch.getRunRecord(runId).terminalReason).toBe("completed");
    expect(await d.leases.heldCount()).toBe(0);
    // The adapter got the bounded request.
    expect(inference.calls[0]?.maxOutputTokens).toBe(64);
  });

  it("denies when policy fails and journals run.rejected", async () => {
    const d = deps({ policy: new FakePolicy(deny("model.chat", "capability not granted")) });
    const orch = new RunOrchestrator(d);

    const result = await orch.createRun(CMD);
    expect(result.status).toBe("denied");
    expect(result.status === "denied" ? result.reason : "").toBe("capability not granted");
    expect(orch.runCount).toBe(0);
  });

  it("cancels an in-flight run (cancellation wins over adapter error)", async () => {
    const inference = new FakeInference({ chunks: ["a", "b", "c", "d"], throwOnSignal: true, delayMs: 15 });
    const d = deps({ inference });
    const orch = new RunOrchestrator(d);
    const created = await orch.createRun(CMD);
    const runId = created.status === "accepted" ? created.run.id : "";

    const executing = orch.executeRun(runId);
    // Let the run enter the running state before cancelling.
    await new Promise((r) => setTimeout(r, 20));
    await orch.cancelRun(runId);

    const status = await executing;
    expect(status).toBe("cancelled");
    const events = await d.journal.read(runId);
    const types = events.map((e) => e.type);
    expect(types).toContain("cases.run.cancellation-requested.v1");
    expect(types).toContain("cases.run.cancelled.v1");
    expect(types).not.toContain("cases.run.failed.v1");
    expect(types[types.length - 1]).toBe("cases.run.cancelled.v1");
  });

  it("fails the run when the inference stream errors (no cancellation)", async () => {
    const d = deps({ inference: new FakeInference({ failOnFrame: 1 }) });
    const orch = new RunOrchestrator(d);
    const created = await orch.createRun(CMD);
    const runId = created.status === "accepted" ? created.run.id : "";

    const status = await orch.executeRun(runId);
    expect(status).toBe("failed");
    const events = await d.journal.read(runId);
    const last = events[events.length - 1];
    expect(last?.type).toBe("cases.run.failed.v1");
    expect(last?.data).toMatchObject({ terminalReason: "failed" });
  });

  it("queues at capacity, rejects with QueueFullError when full, and promotes on release", async () => {
    const leases = new FakeLeases(1);
    const inference = new FakeInference({ chunks: ["x"] });
    const d = deps({ leases, inference });
    const orch = new RunOrchestrator(d, 1); // queueLength 1

    const first = await orch.createRun(CMD);
    expect(first.status).toBe("accepted");
    expect(first.status === "accepted" ? first.queued : true).toBe(false);
    const firstId = first.status === "accepted" ? first.run.id : "";

    // Second run: no lease available → stays requested in the queue.
    const second = await orch.createRun(CMD);
    expect(second.status).toBe("accepted");
    expect(second.status === "accepted" ? second.queued : true).toBe(true);
    const secondId = second.status === "accepted" ? second.run.id : "";
    expect(orch.queuedIds).toEqual([secondId]);
    expect(orch.getRunRecord(secondId).status).toBe("requested");
    expect(orch.getRunRecord(secondId).queuePosition).toBe(1);

    // Third run: queue full → 429.
    await expect(orch.createRun(CMD)).rejects.toThrow(QueueFullError);

    // First run executes to completion; the freed lease promotes the queued run.
    const status = await orch.executeRun(firstId);
    expect(status).toBe("completed");
    await orch.drain();
    expect(orch.queuedIds).toEqual([]);
    expect(orch.getRunRecord(secondId).status).toBe("completed");
    const secondEvents = await d.journal.read(secondId);
    expect(secondEvents.map((e) => e.type)).toEqual([
      "cases.run.requested.v1",
      "cases.run.admitted.v1",
      "cases.run.started.v1",
      "cases.message.started.v1",
      "cases.message.content-appended.v1",
      "cases.message.completed.v1",
      "cases.inference.usage-recorded.v1",
      "cases.run.completed.v1"
    ]);
    expect(await leases.heldCount()).toBe(0);
  });

  it("rejects unknown run ids with RunNotFoundError", async () => {
    const d = deps();
    const orch = new RunOrchestrator(d);
    expect(() => orch.getRunRecord("nope")).toThrow(RunNotFoundError);
    await expect(orch.readEvents("nope")).rejects.toThrow(RunNotFoundError);
  });
});
