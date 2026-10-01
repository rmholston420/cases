/**
 * G4c3d live proof: the SSE-lane telemetry — a `cases.stream.publish` span
 * plus the `cases_sse_*` metrics — through the REAL Fastify shell with the
 * telemetry wired EXACTLY as start.ts / composition.ts do it, against a REAL
 * local OTLP sink.
 *
 * This is not a mock of the instrumentation. It stands up a real OTLP
 * collector, starts a real `OtelObservability` (real `NodeSDK`), builds the
 * real app shell with real run routes (real SQLite journal, real policy, real
 * LlamaCppInferenceAdapter speaking SSE to a local fake llama.cpp), then drives
 * REAL SSE connections over the loopback socket and asserts the
 * `cases.stream.publish` span + `cases_sse_connections_active` gauge +
 * `cases_sse_reconnections_total` counter actually reached the wire.
 *
 * What this exercises that a unit test cannot:
 *   - the span opens when the stream connection opens and closes in the route's
 *     `closeStream` funnel (NOT Fastify's `onResponse`, which the hijacked SSE
 *     route bypasses — the ADR-0023 "close off the raw socket" reasoning);
 *   - `cases.stream.status` distinguishes a clean end (terminal seen →
 *     `completed`) from a client disconnect (`disconnected`);
 *   - a `Last-Event-ID` (reconnection) increments the reconnect counter;
 *   - the up-down `cases_sse_connections_active` gauge reads 1 while a stream
 *     is live and the span closes exactly once per connection (no leaks).
 *
 * The wire is OTLP/JSON (0.222.0 default), so the assertions decode the real
 * payload.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { buildApp, type BuiltApp } from "../../src/bootstrap/app.js";
import {
  ConstitutionPolicy,
  createConstitutionLoader,
  RUN_DEFAULT_TEMPERATURE
} from "../../src/bootstrap/composition.js";
import { createSseTelemetry } from "../../src/bootstrap/sse-telemetry.js";
import { RunRequestValidator } from "../../src/bootstrap/run-wire.js";
import type { RunRouteDeps } from "../../src/bootstrap/run-routes.js";
import { InMemoryRunLeaseTable } from "../../src/slices/run/adapters/run-lease-table.js";
import { LlamaCppInferenceAdapter } from "../../src/slices/run/adapters/llamacpp-inference.js";
import {
  SystemClock,
  RandomIdGenerator,
  type PolicyPort
} from "../../src/slices/foundation/index.js";
import { RunOrchestrator } from "../../src/slices/run/index.js";
import { SqliteEventJournal, type EventJournalPort } from "@cases/event-journal";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";

const TEST_HOST = "127.0.0.1";
const API_PORT = 8424; // auxiliary (distinct from http-request's 8423 / sse-cancel's 8423)
const MODEL = "qwen3.8-27b-code";
const DEFAULTS = {
  defaultModel: MODEL,
  defaultTemperature: RUN_DEFAULT_TEMPERATURE,
  defaultMaxOutputTokens: 4096,
  hardMaxOutputTokens: 8192
} as const;

/* ------------------------------------------------------------------ */
/* OTLP collector harness (mirrors http-request / run-orchestrator)    */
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
  await new Promise<void>((resolve) => server.listen(0, TEST_HOST, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${TEST_HOST}:${port}`,
    seen,
    stop: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  };
}

function findSpan(
  doc: Record<string, unknown>,
  name: string,
  match?: (attrs: Record<string, unknown>) => boolean
): { traceId: string; spanId: string; attrs: Record<string, unknown> } | null {
  const resourceSpans = (doc["resourceSpans"] ?? []) as Record<string, unknown>[];
  for (const rs of resourceSpans) {
    const scopeSpans = (rs["scopeSpans"] ?? []) as Record<string, unknown>[];
    for (const ss of scopeSpans) {
      const spans = (ss["spans"] ?? []) as Record<string, unknown>[];
      for (const sp of spans) {
        if (sp["name"] !== name) continue;
        const attrs: Record<string, unknown> = {};
        for (const a of (sp["attributes"] ?? []) as {
          key: string;
          value: Record<string, unknown>;
        }[]) {
          const v = a.value;
          attrs[a.key] =
            v["stringValue"] ?? v["intValue"] ?? v["boolValue"] ?? v["doubleValue"] ?? null;
        }
        if (match !== undefined && !match(attrs)) continue;
        return { traceId: String(sp["traceId"]), spanId: String(sp["spanId"]), attrs };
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

/**
 * Walk OTLP metrics JSON → all dataPoint numeric values for `name`, across
 * `sum` (counter + up-down counter) and `gauge` data containers. OTLP proto3
 * JSON encodes `asDouble` as a raw JSON number and `asInt` as a string, so the
 * value is the field itself — not a `{value}` wrapper.
 */
function metricValues(doc: Record<string, unknown>, name: string): number[] {
  const values: number[] = [];
  const resourceMetrics = (doc["resourceMetrics"] ?? []) as Record<string, unknown>[];
  for (const rm of resourceMetrics) {
    const scopeMetrics = (rm["scopeMetrics"] ?? []) as Record<string, unknown>[];
    for (const sm of scopeMetrics) {
      for (const m of (sm["metrics"] ?? []) as Record<string, unknown>[]) {
        if (String(m["name"]) !== name) continue;
        for (const container of [m["sum"], m["gauge"], m["histogram"]] as Record<
          string,
          unknown
        >[]) {
          if (container === undefined) continue;
          for (const dp of (container["dataPoints"] ?? []) as Record<string, unknown>[]) {
            const num = dp["asDouble"] ?? dp["asInt"];
            if (num !== undefined) values.push(Number(num));
          }
        }
      }
    }
  }
  return values;
}

/* ------------------------------------------------------------------ */
/* Fake llama.cpp (gap-based stream; mirrors sse-cancel / http)        */
/* ------------------------------------------------------------------ */

function startFakeLlamaCpp(gapMs: number): Promise<{ base: string; close: () => Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: MODEL }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}\n\n`);
        setTimeout(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "world" } }] })}\n\n`);
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { completion_tokens: 2 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, gapMs);
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end("{}");
  });
  return new Promise((resolve) => {
    server.listen(0, TEST_HOST, () => {
      const addr = server.address() as AddressInfo;
      resolve({
        base: `http://${TEST_HOST}:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r()))
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* SSE client helpers (mirrors sse-cancel.test.ts)                      */
/* ------------------------------------------------------------------ */

interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

function parseSse(body: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const block of body.split("\n\n")) {
    if (block === "") continue;
    const frame: SseFrame = {};
    for (const line of block.split("\n")) {
      if (line.startsWith("id: ")) frame.id = line.slice(4);
      else if (line.startsWith("event: ")) frame.event = line.slice(7);
      else if (line.startsWith("data: ")) frame.data = line.slice(6);
      else if (line.startsWith(": ")) frame.comment = line.slice(2);
    }
    frames.push(frame);
  }
  return frames;
}

/** Collect frames until the stream closes or `timeoutMs` elapses. */
async function collectSse(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 8000
): Promise<SseFrame[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: controller.signal });
    if (!res.ok || !res.body) {
      return [{ comment: `unexpected ${res.status}` }];
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return parseSse(text);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* App + observability lifecycle                                       */
/* ------------------------------------------------------------------ */

let built: BuiltApp;
let journal: EventJournalPort;
let llm: { base: string; close: () => Promise<void> };
let adapter: OtelObservability;
let collector: { url: string; stop: () => Promise<void>; seen: Captured[] };
let base: string;

beforeAll(async () => {
  collector = await startCollector();
  adapter = new OtelObservability({
    options: {
      serviceName: "cases-control-plane",
      serviceVersion: "0.0.0-test",
      logLevel: "info",
      otelEnabled: true,
      otlpEndpoint: collector.url,
      metricsEnabled: true
    },
    spanExportDelayMs: 10,
    metricExportIntervalMs: 20
  });
  await adapter.start();

  // 1500 ms gap → the run stays active long enough for a mid-run SSE client to
  // attach (tail mode) and hold the stream open, so the up-down gauge reads 1
  // for a real window that the 20 ms metric reader can observe.
  llm = await startFakeLlamaCpp(1500);
  journal = new SqliteEventJournal({ file: ":memory:" });
  const policy: PolicyPort = new ConstitutionPolicy(await createConstitutionLoader().load());
  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(2),
      inference: new LlamaCppInferenceAdapter(llm.base),
      clock: new SystemClock(),
      ids: new RandomIdGenerator()
    },
    8
  );
  // WIRE TELEMETRY EXACTLY AS start.ts / composition.ts DO — the whole point:
  // both the HTTP lane (buildApp telemetry) and the SSE lane (runRoutes
  // sseTelemetry) come from the same real Telemetry port.
  const telemetry = adapter.telemetry();
  const deps: RunRouteDeps = {
    orchestrator,
    validator: new RunRequestValidator(),
    journal,
    policy,
    sseTelemetry: createSseTelemetry(telemetry),
    ...DEFAULTS
  };
  built = await buildApp({
    rateLimitMaxPerSecond: 500,
    runRoutes: deps,
    telemetry
  });
  await built.app.listen({ host: TEST_HOST, port: API_PORT });
  base = `http://${TEST_HOST}:${API_PORT}`;
});

afterAll(async () => {
  await built?.drainRuns();
  await built?.app.close();
  await journal?.close();
  await llm?.close();
  await adapter?.shutdown();
  await collector?.stop();
});

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

function createRun(): Promise<string> {
  return fetch(`${base}/api/v1/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "Say hello" }] })
  }).then(async (res) => {
    expect(res.status).toBe(202);
    const body = (await res.json()) as { run: { id: string } };
    return body.run.id;
  });
}

async function waitForStatus(runId: string, want: string, tries = 200): Promise<boolean> {
  for (let i = 0; i < tries; i += 1) {
    const r = await fetch(`${base}/api/v1/runs/${runId}`);
    if (r.status === 200) {
      const rec = (await r.json()) as { status: string };
      if (rec.status === want) return true;
      if (["completed", "cancelled", "failed"].includes(rec.status) && rec.status !== want) {
        return false;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

describe("SSE telemetry (real SSE, real OTLP sink)", () => {
  it("spans a completed stream: cases.stream.publish with run id + status=completed + frames", async () => {
    const runId = await createRun();
    expect(await waitForStatus(runId, "completed")).toBe(true);

    const frames = await collectSse(`${base}/api/v1/runs/${runId}/events`);
    const events = frames.filter((f) => f.event !== undefined).map((f) => f.event!);
    expect(events.at(-1)).toBe("RUN_FINISHED"); // the stream replayed to terminal

    const span = await waitForStreamSpan((a) => a["cases.run.id"] === runId);
    expect(span, "cases.stream.publish span exported").not.toBeNull();
    expect(span!.attrs["cases.run.id"]).toBe(runId);
    // Clean end (terminal seen) → status completed, not disconnected.
    expect(span!.attrs["cases.stream.status"]).toBe("completed");
    // frames_sent is a real measurement (the replayed frame count), > 0.
    const framesSent = Number(span!.attrs["cases.stream.frames_sent"]);
    expect(Number.isFinite(framesSent)).toBe(true);
    expect(framesSent).toBeGreaterThan(0);
  }, 20000);

  it("reconnection via Last-Event-ID fires cases_sse_reconnections_total", async () => {
    const runId = await createRun();
    expect(await waitForStatus(runId, "completed")).toBe(true);

    // A Last-Event-ID (client resume) → the reconnect counter increments.
    const frames = await collectSse(`${base}/api/v1/runs/${runId}/events`, {
      "Last-Event-ID": "1"
    });
    expect(frames.length).toBeGreaterThan(0);

    // The counter is cumulative — once incremented it stays ≥ 1 on the wire,
    // and the run id travels as an attribute value.
    await waitForMetricPresent("cases_sse_reconnections_total");
    const wire = metricsWire();
    expect(wire).toContain("cases_sse_reconnections_total");
    expect(wire).toContain("cases.run.id");
    expect(wire).toContain(runId);
  }, 20000);

  it("observes cases_sse_connections_active at 1 while a stream is live (mid-run)", async () => {
    const runId = await createRun();
    // Connect while the run is still active (the 400 ms LLM gap keeps the SSE
    // stream open), so the up-down gauge reads 1 during the live window.
    const streamDone = collectSse(`${base}/api/v1/runs/${runId}/events`);
    const sawActive = await waitForSseActiveAtLeast(1, 5000);
    await streamDone;
    expect(sawActive, "gauge observed at ≥ 1 while the stream was live").toBe(true);
  }, 20000);

  it("exactly one closed cases.stream.publish span per SSE connection (3 total, no leaks)", async () => {
    // Three SSE connections across the suite (test 1 completed replay, test 2
    // reconnect, test 3 mid-run). Each must close its span EXACTLY once — no
    // leaks from the hijacked route (which bypasses Fastify's onResponse).
    const count = await waitForStreamSpanCount(3);
    expect(count).toBe(3);
  }, 20000);
});

/* ------------------------------------------------------------------ */
/* Poll helpers                                                         */
/* ------------------------------------------------------------------ */

function streamSpanCount(doc: Record<string, unknown>): number {
  return spanNames(doc).filter((n) => n === "cases.stream.publish").length;
}

/** Bounded poll: merged trace document (≥1 export) or a deadline. */
async function tracesDoc(timeoutMs = 4000): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const traces = collector.seen.filter((s) => s.path === "/v1/traces");
    if (traces.length > 0) {
      const merged: Record<string, unknown> = { resourceSpans: [] };
      for (const t of traces) {
        const parsed = JSON.parse(t.body.toString("utf8")) as Record<string, unknown>;
        (merged["resourceSpans"] as unknown[]).push(
          ...((parsed["resourceSpans"] ?? []) as Record<string, unknown>[])
        );
      }
      return merged;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

async function waitForStreamSpan(
  match: (attrs: Record<string, unknown>) => boolean,
  timeoutMs = 4000
): Promise<{ traceId: string; spanId: string; attrs: Record<string, unknown> } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await tracesDoc();
    if (doc !== undefined) {
      const span = findSpan(doc, "cases.stream.publish", match);
      if (span !== null) return span;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

async function waitForStreamSpanCount(target: number, timeoutMs = 4000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < deadline) {
    const doc = await tracesDoc();
    if (doc !== undefined) {
      count = streamSpanCount(doc);
      if (count >= target) return count;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return count;
}

/** Concatenated raw wire of every /v1/metrics export seen so far. */
function metricsWire(): string {
  return collector.seen
    .filter((s) => s.path === "/v1/metrics")
    .map((s) => s.body.toString("utf8"))
    .join("\n");
}

/** Bounded poll: merged metrics document (≥1 export) or a deadline. */
async function metricsDoc(timeoutMs = 4000): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const metrics = collector.seen.filter((s) => s.path === "/v1/metrics");
    if (metrics.length > 0) {
      const merged: Record<string, unknown> = { resourceMetrics: [] };
      for (const m of metrics) {
        const parsed = JSON.parse(m.body.toString("utf8")) as Record<string, unknown>;
        (merged["resourceMetrics"] as unknown[]).push(
          ...((parsed["resourceMetrics"] ?? []) as Record<string, unknown>[])
        );
      }
      return merged;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return undefined;
}

async function waitForMetricPresent(name: string, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await metricsDoc();
    if (doc !== undefined && metricValues(doc, name).length > 0) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/**
 * Bounded poll: true once `cases_sse_connections_active` is observed with any
 * dataPoint value ≥ `min` (the live gauge window).
 */
async function waitForSseActiveAtLeast(min: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await metricsDoc();
    if (doc !== undefined) {
      const vals = metricValues(doc, "cases_sse_connections_active");
      if (vals.some((v) => v >= min)) return true;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return false;
}
