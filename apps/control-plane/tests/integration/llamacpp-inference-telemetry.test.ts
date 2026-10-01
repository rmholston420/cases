/**
 * G4c3a live proof: the inference adapter's telemetry (spans + metrics)
 * through the REAL adapter against a REAL local OTLP sink and a REAL
 * loopback llama.cpp-shaped SSE server (no fetch mocks — the user's
 * live-tests rule).
 *
 * This is not a mock of the instrumentation. It stands up:
 *   - a real HTTP OTLP collector (captures /v1/traces + /v1/metrics),
 *   - a real `OtelObservability` (real `NodeSDK`),
 *   - a real loopback llama.cpp SSE server (OpenAI-compatible streaming),
 *   - a real `LlamaCppInferenceAdapter` wired to `adapter.telemetry()`,
 *     constructed AFTER `adapter.start()` — exactly the composition-root
 *     ordering (ADR-0021) that binds the instruments to the live meter.
 * Then it drives real `ping()` + `stream()` calls and asserts the
 * inference spec spans + `cases_inference_*` metrics reached the wire.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { LlamaCppInferenceAdapter } from "../../src/slices/run/adapters/llamacpp-inference.js";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";
import type { InferenceRequest } from "../../src/slices/run/ports/inference.js";
import { SpanStatusCode } from "@opentelemetry/api";

const MODEL = "qwen3.8-27b-code";
const REQUEST: InferenceRequest = {
  model: MODEL,
  userPrompt: "Say hello.",
  temperature: 0.2,
  maxOutputTokens: 64,
  connectTimeoutMs: 3000,
  streamIdleTimeoutMs: 5000
};

const servers: Server[] = [];

function listen(server: Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function sseBlock(data: unknown): string {
  return `data: ${JSON.stringify(data)}`;
}

/** A loopback llama.cpp-shaped SSE endpoint (GET /v1/models + POST stream). */
function inferenceServer(opts: { failCompletions?: boolean; status?: number }): Server {
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: MODEL }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (opts.failCompletions) {
        res.writeHead(opts.status ?? 500);
        res.end("internal inference error");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`${sseBlock({ choices: [{ delta: { content: "Hel" } }] })}\n\n`);
      res.write(`${sseBlock({ choices: [{ delta: { content: "lo" } }] })}\n\n`);
      res.write(
        `${sseBlock({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { completion_tokens: 7, prompt_tokens: 5 }
        })}\n\n`
      );
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

/* ------------------------------------------------------------------ */
/* OTLP collector harness (mirrors run-orchestrator-telemetry.test.ts) */
/* ------------------------------------------------------------------ */

type Captured = { method: string; path: string; body: Buffer };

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
      seen.push({ method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks) });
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
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
  };
}

function adapterOptions(otlpEndpoint: string) {
  return {
    serviceName: "cases-control-plane",
    serviceVersion: "0.0.0-test",
    logLevel: "info",
    otelEnabled: true,
    otlpEndpoint,
    metricsEnabled: true
  };
}

function findSpan(
  doc: Record<string, unknown>,
  name: string
): {
  traceId: string;
  parentSpanId: string;
  status: unknown;
  attrs: Record<string, unknown>;
} | null {
  const resourceSpans = (doc["resourceSpans"] ?? []) as Record<string, unknown>[];
  for (const rs of resourceSpans) {
    const scopeSpans = (rs["scopeSpans"] ?? []) as Record<string, unknown>[];
    for (const ss of scopeSpans) {
      for (const sp of (ss["spans"] ?? []) as Record<string, unknown>[]) {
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
            parentSpanId: String(sp["parentSpanId"] ?? ""),
            status: sp["status"],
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
  for (const rs of (doc["resourceSpans"] ?? []) as Record<string, unknown>[]) {
    for (const ss of (rs["scopeSpans"] ?? []) as Record<string, unknown>[]) {
      for (const sp of (ss["spans"] ?? []) as Record<string, unknown>[])
        names.push(String(sp["name"]));
    }
  }
  return names;
}

function metricNames(doc: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const rm of (doc["resourceMetrics"] ?? []) as Record<string, unknown>[]) {
    for (const sm of (rm["scopeMetrics"] ?? []) as Record<string, unknown>[]) {
      for (const m of (sm["metrics"] ?? []) as Record<string, unknown>[])
        names.push(String(m["name"]));
    }
  }
  return names;
}

type Collector = { url: string; stop: () => Promise<void>; seen: Captured[] };

/**
 * Runs `fn` against a live inference server + real OTLP collector, with the
 * adapter constructed AFTER `adapter.start()` (the composition-root ordering
 * that binds instruments to the live meter). Returns the collector so the
 * caller can assert on the flushed wire payload after shutdown.
 */
async function withTelemetry(
  fn: (base: string, inference: LlamaCppInferenceAdapter) => Promise<void>,
  fail = false
): Promise<Collector> {
  const collector = await startCollector();
  const model = inferenceServer({ failCompletions: fail, status: 500 });
  servers.push(model);
  const base = await listen(model);

  const adapter = new OtelObservability({
    options: adapterOptions(collector.url),
    spanExportDelayMs: 10,
    metricExportIntervalMs: 20
  });
  await adapter.start();

  // Composition-root ordering (ADR-0021): construct the adapter AFTER start()
  // so its instruments bind to the live global meter, not a no-op proxy.
  const inference = new LlamaCppInferenceAdapter(base, adapter.telemetry());

  try {
    await fn(base, inference);
    // One flush window, then flush everything on shutdown.
    await new Promise((r) => setTimeout(r, 60));
    await adapter.shutdown();
  } finally {
    await collector.stop();
    while (servers.length > 0) {
      const s = servers.pop();
      if (s !== undefined) await new Promise((r) => s.close(r));
    }
  }
  return collector;
}

afterEach(() => {
  // Defensive: drain any servers the helper did not clean up.
  for (const s of servers.splice(0)) void s.close();
});

describe("LlamaCppInferenceAdapter telemetry (real OTLP sink)", () => {
  it("exports the discover/connect/stream spans + inference metrics on a successful stream", async () => {
    let base = "";
    const collector = await withTelemetry(async (b, inference) => {
      base = b;
      // ping() → cases.inference.discover span.
      expect(await inference.ping()).toBe(true);
      // stream() → cases.inference.stream, with cases.inference.connect nested
      // inside the request phase.
      const result = await inference.stream(REQUEST, () => {}, new AbortController().signal);
      expect(result.fullText).toBe("Hello");
      expect(result.tokensUsed).toBe(7);
    });

    // --- Spans ------------------------------------------------------------
    const traces = collector.seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const doc = JSON.parse(traces[0]!.body.toString("utf8")) as Record<string, unknown>;
    const names = spanNames(doc);
    expect(names).toContain("cases.inference.discover");
    expect(names).toContain("cases.inference.connect");
    expect(names).toContain("cases.inference.stream");

    // The discover span is a self-contained top-level span (no parent) and is
    // labelled with the model server it probed.
    const discover = findSpan(doc, "cases.inference.discover");
    expect(discover, "discover span exported").not.toBeNull();
    expect(discover!.parentSpanId, "discover has no parent").toBe("");
    expect(discover!.attrs["cases.model.server"]).toBe(base);

    // The stream span is labelled with the model + operation and carries the
    // real usage the adapter measured from the SSE stream (genuine values,
    // not echoes).
    const stream = findSpan(doc, "cases.inference.stream");
    expect(stream, "stream span exported").not.toBeNull();
    expect(stream!.attrs["cases.model.id"]).toBe(MODEL);
    expect(stream!.attrs["gen_ai.operation.name"]).toBe("chat");
    expect(stream!.attrs["gen_ai.usage.output_tokens"]).toBe(7);
    expect(stream!.attrs["gen_ai.usage.input_tokens"]).toBe(5);
    expect(stream!.traceId).toMatch(/^[0-9a-f]{32}$/);

    // connect is a measured child of stream.
    const connect = findSpan(doc, "cases.inference.connect");
    expect(connect, "connect span exported").not.toBeNull();
    expect(connect!.parentSpanId).not.toBe("");

    // --- Metrics ----------------------------------------------------------
    const metrics = collector.seen.filter((s) => s.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const mdoc = JSON.parse(metrics[0]!.body.toString("utf8")) as Record<string, unknown>;
    const mnames = metricNames(mdoc);
    // TTFT histogram, TPS histogram, and the two token counters that fired
    // during this successful stream.
    expect(mnames).toContain("cases_inference_time_to_first_token_seconds");
    expect(mnames).toContain("cases_inference_tokens_per_second");
    expect(mnames).toContain("cases_inference_input_tokens_total");
    expect(mnames).toContain("cases_inference_output_tokens_total");

    // A real measurement reached the wire: the model id is a metric attribute
    // value (not just a span attribute), proving the counters recorded with
    // the correct label.
    const wire = metrics[0]!.body.toString("utf8");
    expect(wire).toContain("cases.model.id");
    expect(wire).toContain(MODEL);
  });

  it("emits cases_inference_errors_total when the stream fails", async () => {
    const collector = await withTelemetry(async (_base, inference) => {
      // ping() still succeeds (the /v1/models endpoint is healthy); the
      // stream POST returns 500 → the adapter throws.
      expect(await inference.ping()).toBe(true);
      await expect(
        inference.stream(REQUEST, () => {}, new AbortController().signal)
      ).rejects.toThrow(/inference HTTP 500/);
    }, true);

    const traces = collector.seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const doc = JSON.parse(traces[0]!.body.toString("utf8")) as Record<string, unknown>;
    // The stream span was still exported — this time with a failed status.
    const stream = findSpan(doc, "cases.inference.stream");
    expect(stream, "stream span exported on failure").not.toBeNull();
    expect((stream!.status as { code?: unknown })?.code).toBe(SpanStatusCode.ERROR);

    const metrics = collector.seen.filter((s) => s.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const mdoc = JSON.parse(metrics[0]!.body.toString("utf8")) as Record<string, unknown>;
    expect(metricNames(mdoc)).toContain("cases_inference_stream_errors_total");
    // The error is labelled by model so dashboards can isolate per-model.
    expect(metrics[0]!.body.toString("utf8")).toContain(MODEL);
  });
});
