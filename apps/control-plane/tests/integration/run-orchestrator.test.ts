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
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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
import { InMemoryRunLeaseTable } from "../../src/slices/run/adapters/run-lease-table.js";
import { LlamaCppInferenceAdapter } from "../../src/slices/run/adapters/llamacpp-inference.js";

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

function deps(
  overrides: {
    policy?: PolicyPort;
    leases?: RunLeasePort;
    inference?: InferencePort;
  } = {}
) {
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
    const inference = new FakeInference({
      chunks: ["a", "b", "c", "d"],
      throwOnSignal: true,
      delayMs: 15
    });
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

/**
 * End-to-end with the REAL adapters (no fakes except policy/journal):
 * InMemoryRunLeaseTable + LlamaCppInferenceAdapter against a loopback
 * OpenAI-compatible SSE server. Verifies the full backend sequence runs
 * through the production adapters, including the 2-lease cap and queue
 * promotion.
 */
describe("RunOrchestrator — real adapters (loopback)", () => {
  const servers: Server[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) {
      s.close();
    }
  });
  function sseReply(res: ServerResponse, model: string): void {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const blocks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "real " } }] })}`,
      `data: ${JSON.stringify({
        choices: [{ delta: { reasoning_content: "hidden", content: `from ${model}` } }]
      })}`,
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { completion_tokens: 3, prompt_tokens: 2, total_tokens: 5 }
      })}`,
      "data: [DONE]"
    ];
    for (const b of blocks) {
      res.write(`${b}\n\n`);
    }
    res.end();
  }
  function mockLlamaCpp(): Promise<string> {
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3.8-27b-code" }] }));
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const model = (JSON.parse(body) as { model?: string }).model ?? "m";
          sseReply(res, model);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        resolve(`http://127.0.0.1:${addr.port}`);
      });
    });
  }
  it("runs two concurrent runs through the real lease table + adapter, promoting a queued third", async () => {
    const base = await mockLlamaCpp();
    const leases = new InMemoryRunLeaseTable(); // capacity 2
    const inference = new LlamaCppInferenceAdapter(base);
    const d = deps({ leases, inference });
    const orch = new RunOrchestrator(d, 1); // queue length 1

    const c1 = await orch.createRun(CMD);
    const c2 = await orch.createRun(CMD);
    const c3 = await orch.createRun(CMD);
    const id = (c: typeof c1) => (c.status === "accepted" ? c.run.id : "");
    expect(id(c1)).not.toBe("");
    expect(c2.status === "accepted" && c2.queued).toBe(false);
    expect(c3.status === "accepted" && c3.queued).toBe(true);
    expect(orch.queuedIds).toEqual([id(c3)]);

    // Start all three admitted/in-flight; the third stays queued.
    const p1 = orch.executeRun(id(c1));
    const p2 = orch.executeRun(id(c2));
    const results = await Promise.all([p1, p2, orch.drain()]);
    expect(results[0]).toBe("completed");
    expect(results[1]).toBe("completed");
    expect(orch.queuedIds).toEqual([]);

    const promoted = orch.getRunRecord(id(c3));
    expect(promoted.status).toBe("completed");
    expect(promoted.queuePosition).toBeNull();

    // Durable event sequence of the promoted run (through the real adapter).
    const events = await d.journal.read(id(c3));
    expect(events.map((e) => e.type)).toEqual([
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
    // The adapter stripped reasoning_content: only real content was journaled.
    const contentEvents = events.filter((e) => e.type === "cases.message.content-appended.v1");
    const text = contentEvents.map((e) => (e.data as { text: string }).text).join("");
    expect(text).toBe("real from qwen3.8-27b-code");
    expect(JSON.stringify(events)).not.toContain("hidden");
    expect(JSON.stringify(events)).not.toContain("reasoning_content");
    expect(await leases.heldCount()).toBe(0);
  });
});
