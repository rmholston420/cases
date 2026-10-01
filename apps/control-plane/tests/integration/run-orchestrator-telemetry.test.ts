/**
 * G4c2 live proof: the run orchestrator's telemetry (spans + metrics) through
 * the REAL adapter against a REAL local OTLP sink.
 *
 * This is not a mock of the instrumentation. It stands up a real HTTP OTLP
 * collector, starts a real `OtelObservability` (real `NodeSDK`), wires a real
 * `RunOrchestrator` to `adapter.telemetry()` (exactly what the composition
 * root does), then drives real runs to completion/failure/denial and asserts
 * the orchestrator's spec spans + `cases_*` run-lane metrics actually reached
 * the wire (method/path/body). The wire is OTLP/JSON (0.222.0 default), so the
 * assertions decode the real payload and check span names/attributes and
 * metric names.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect } from "vitest";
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
  RunOrchestrator,
  type CreateRunCommand,
  type InferenceFrame,
  type InferencePort,
  type InferenceRequest,
  type InferenceResult,
  type RunLeasePort
} from "../../src/slices/run/index.js";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";

/* ------------------------------------------------------------------ */
/* OTLP collector harness (mirrors otel-observability.test.ts)         */
/* ------------------------------------------------------------------ */

type Captured = {
  method: string;
  path: string;
  contentType: string;
  bodyBytes: number;
  body: Buffer;
};

async function startCollector(): Promise<{
  url: string;
  stop: () => Promise<void>;
  seen: Captured[];
}> {
  const seen: Captured[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      seen.push({
        method: req.method ?? "",
        path: req.url ?? "",
        contentType: req.headers["content-type"] ?? "",
        bodyBytes: body.byteLength,
        body
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    stop: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}

function adapterOptions(otelEnabled: boolean, otlpEndpoint: string) {
  return {
    serviceName: "cases-control-plane",
    serviceVersion: "0.0.0-test",
    logLevel: "info",
    otelEnabled,
    otlpEndpoint,
    metricsEnabled: true
  };
}

function findSpan(
  doc: Record<string, unknown>,
  name: string
): {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  attrs: Record<string, unknown>;
} | null {
  const resourceSpans = (doc["resourceSpans"] ?? []) as Record<string, unknown>[];
  for (const rs of resourceSpans) {
    const scopeSpans = (rs["scopeSpans"] ?? []) as Record<string, unknown>[];
    for (const ss of scopeSpans) {
      const spans = (ss["spans"] ?? []) as Record<string, unknown>[];
      for (const sp of spans) {
        if (sp["name"] === name) {
          const attrs: Record<string, unknown> = {};
          for (const a of (sp["attributes"] ?? []) as {
            key: string;
            value: Record<string, unknown>;
          }[]) {
            const v = a.value;
            attrs[a.key] =
              v["stringValue"] ?? v["intValue"] ?? v["boolValue"] ?? v["doubleValue"] ?? null;
          }
          return {
            traceId: String(sp["traceId"]),
            spanId: String(sp["spanId"]),
            parentSpanId: String(sp["parentSpanId"] ?? ""),
            attrs
          };
        }
      }
    }
  }
  return null;
}

function spanNames(doc: Record<string, unknown>): string[] {
  const names: string[] = [];
  const resourceSpans = (doc["resourceSpans"] ?? []) as Record<string, unknown>[];
  for (const rs of resourceSpans) {
    const scopeSpans = (rs["scopeSpans"] ?? []) as Record<string, unknown>[];
    for (const ss of scopeSpans) {
      for (const sp of (ss["spans"] ?? []) as Record<string, unknown>[]) {
        names.push(String(sp["name"]));
      }
    }
  }
  return names;
}

function metricNames(doc: Record<string, unknown>): string[] {
  const names: string[] = [];
  const resourceMetrics = (doc["resourceMetrics"] ?? []) as Record<string, unknown>[];
  for (const rm of resourceMetrics) {
    const scopeMetrics = (rm["scopeMetrics"] ?? []) as Record<string, unknown>[];
    for (const sm of scopeMetrics) {
      for (const m of (sm["metrics"] ?? []) as Record<string, unknown>[]) {
        names.push(String(m["name"]));
      }
    }
  }
  return names;
}

/* ------------------------------------------------------------------ */
/* Deterministic fakes (policy, lease, inference)                       */
/* ------------------------------------------------------------------ */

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

/** Succeeds on the first stream call, throws on the second (a failed run). */
class FailOnSecondInference implements InferencePort {
  private calls = 0;
  async stream(
    _request: InferenceRequest,
    onFrame: (frame: InferenceFrame) => void,
    _signal: AbortSignal
  ): Promise<InferenceResult> {
    this.calls += 1;
    if (this.calls === 2) {
      throw new Error("stream-error");
    }
    onFrame({ kind: "content", text: "ok" });
    onFrame({ kind: "usage", tokens: 1 });
    return { finishReason: "stop", fullText: "ok", tokensUsed: 1 };
  }
  async ping(): Promise<boolean> {
    return true;
  }
}

function makeDeps(
  policy: PolicyPort,
  inference: InferencePort,
  clock: ClockPort,
  ids: IdGeneratorPort
) {
  return {
    journal: new InMemoryJournal(),
    policy,
    leases: new FakeLeases(),
    inference,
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

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

describe("RunOrchestrator telemetry (real OTLP sink)", () => {
  it("exports the run-lane spans + lifecycle metrics for completed + failed runs", async () => {
    const { url, stop, seen } = await startCollector();
    const adapter = new OtelObservability({
      options: adapterOptions(true, url),
      spanExportDelayMs: 10,
      metricExportIntervalMs: 20
    });
    await adapter.start();

    const clock = new FixedClock();
    const ids = new SequentialIdGenerator();
    const inference = new FailOnSecondInference();
    // Wired exactly as the composition root does: the real adapter's telemetry
    // satisfies the run slice's local structural port.
    const orch = new RunOrchestrator({
      ...makeDeps(new FakePolicy(), inference, clock, ids),
      telemetry: adapter.telemetry()
    });

    // Run 1 → completed (inference call #1 succeeds).
    const r1 = await orch.createRun(CMD);
    expect(r1.status).toBe("accepted");
    const id1 = r1.status === "accepted" ? r1.run.id : "";
    expect(await orch.executeRun(id1)).toBe("completed");

    // Run 2 → failed (inference call #2 throws).
    const r2 = await orch.createRun(CMD);
    expect(r2.status).toBe("accepted");
    const id2 = r2.status === "accepted" ? r2.run.id : "";
    expect(await orch.executeRun(id2)).toBe("failed");

    // One flush window, then flush on shutdown.
    await new Promise((r) => setTimeout(r, 60));
    await adapter.shutdown();
    await stop();

    // --- Spans -----------------------------------------------------------
    const traces = seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const doc = JSON.parse(traces[0]!.body.toString("utf8")) as Record<string, unknown>;
    const names = spanNames(doc);
    // All four orchestrator-owned spec spans reached the wire.
    expect(names).toContain("cases.policy.evaluate");
    expect(names).toContain("cases.coordination.acquire");
    expect(names).toContain("cases.admission.evaluate");
    expect(names).toContain("cases.run.execute");

    // A real run.execute span carried the terminal status as an attribute.
    const exec = findSpan(doc, "cases.run.execute");
    expect(exec, "run.execute span exported").not.toBeNull();
    expect(exec!.attrs["cases.run.id"]).toBeTypeOf("string");
    expect(exec!.attrs["cases.run.status"]).toBe("completed");
    expect(exec!.attrs["cases.model.id"]).toBe("qwen3.8-27b-code");
    expect(exec!.traceId).toMatch(/^[0-9a-f]{32}$/);

    // The policy span is a measured child of the request; it carries the
    // allow-listed policy version attribute.
    const pol = findSpan(doc, "cases.policy.evaluate");
    expect(pol, "policy.evaluate span exported").not.toBeNull();
    expect(pol!.attrs["cases.policy.version"]).toBe("cases.dev/v1@1.0.0");

    // --- Metrics ---------------------------------------------------------
    const metrics = seen.filter((s) => s.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const mdoc = JSON.parse(metrics[0]!.body.toString("utf8")) as Record<string, unknown>;
    const mnames = metricNames(mdoc);
    expect(mnames).toContain("cases_runs_requested_total");
    expect(mnames).toContain("cases_runs_admitted_total");
    expect(mnames).toContain("cases_runs_completed_total");
    expect(mnames).toContain("cases_runs_failed_total");
    expect(mnames).toContain("cases_runs_active");
    expect(mnames).toContain("cases_runs_queued");
    expect(mnames).toContain("cases_run_duration_seconds");

    // A real measurement (not an echo): a run id + terminal status reached
    // the wire as a metric attribute value.
    const wire = metrics[0]!.body.toString("utf8");
    expect(wire).toContain("cases.run.status");
    expect(wire).toContain("qwen3.8-27b-code");
  });

  it("emits cases_runs_rejected_total when S5 policy denies the run", async () => {
    const { url, stop, seen } = await startCollector();
    const adapter = new OtelObservability({
      options: adapterOptions(true, url),
      spanExportDelayMs: 10,
      metricExportIntervalMs: 20
    });
    await adapter.start();

    const clock = new FixedClock();
    const ids = new SequentialIdGenerator();
    const orch = new RunOrchestrator({
      ...makeDeps(
        new FakePolicy(deny("model.chat", "capability not granted")),
        new FailOnSecondInference(),
        clock,
        ids
      ),
      telemetry: adapter.telemetry()
    });

    const result = await orch.createRun(CMD);
    expect(result.status).toBe("denied");

    await new Promise((r) => setTimeout(r, 60));
    await adapter.shutdown();
    await stop();

    const traces = seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const doc = JSON.parse(traces[0]!.body.toString("utf8")) as Record<string, unknown>;
    // The policy gate still spanned the denial.
    expect(spanNames(doc)).toContain("cases.policy.evaluate");

    const metrics = seen.filter((s) => s.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const mdoc = JSON.parse(metrics[0]!.body.toString("utf8")) as Record<string, unknown>;
    expect(metricNames(mdoc)).toContain("cases_runs_rejected_total");
  });

  it("is inert (no throw) when the orchestrator runs without telemetry wired", async () => {
    // No `telemetry` in deps → NOOP_TELEMETRY. Spans/metrics no-op; the run
    // still executes end-to-end and the SDK is never started.
    const clock = new FixedClock();
    const ids = new SequentialIdGenerator();
    const inference = new FailOnSecondInference();
    const orch = new RunOrchestrator(makeDeps(new FakePolicy(), inference, clock, ids));

    const r = await orch.createRun(CMD);
    expect(r.status).toBe("accepted");
    const id = r.status === "accepted" ? r.run.id : "";
    expect(await orch.executeRun(id)).toBe("completed");
    // drain() resolves to void; the NOOP telemetry must not have thrown.
    await expect(orch.drain()).resolves.toBeUndefined();
  });
});
