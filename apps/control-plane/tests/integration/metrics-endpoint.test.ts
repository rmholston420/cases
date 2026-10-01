/**
 * G4c3f live proof: `GET /metrics` — the Prometheus exposition endpoint
 * (spec §API; ADR-0026) — through the REAL Fastify shell with the telemetry
 * wired EXACTLY as start.ts / composition.ts do it, against a REAL local OTLP
 * sink.
 *
 * This is not a mock of the scrape. It starts a real `OtelObservability`
 * (real `NodeSDK`, `metricsEnabled: true`) whose MeterProvider now carries TWO
 * readers — the periodic OTLP-HTTP push (the pre-existing behavior) and the
 * on-demand `PrometheusExporter` (`preventServerStart: true`, served on the
 * control-plane port, not its own :9464 listener) — builds the real app shell
 * with real run routes (real SQLite journal, real policy, real orchestrator
 * wired to the real OTel telemetry, real LlamaCppInferenceAdapter to a local
 * fake llama.cpp), then scrapes `GET /metrics` over the loopback socket and
 * asserts the real `cases_runs_requested_total` counter actually reached the
 * wire in Prometheus text form.
 *
 * What this exercises that a unit test cannot:
 *   - the OTLP push lane STILL exports after a scrape (both readers coexist on
 *     one MeterProvider — the dual-reader wiring is the crux of ADR-0026);
 *   - the scrape returns `200 text/plain` with the live counter, not a mock;
 *   - the same shell with NO handler (telemetry off) answers an empty 200 —
 *     the endpoint is present but inert, so the OpenAPI path set is stable
 *     whether or not OpenTelemetry is enabled (the user's minimal-change call).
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
const API_PORT = 8426; // auxiliary (distinct from sse's 8424 / audit's 8425)
const MODEL = "qwen3.8-27b-code";
const DEFAULTS = {
  defaultModel: MODEL,
  defaultTemperature: RUN_DEFAULT_TEMPERATURE,
  defaultMaxOutputTokens: 4096,
  hardMaxOutputTokens: 8192
} as const;

/* ------------------------------------------------------------------ */
/* OTLP collector harness (mirrors sse-telemetry)                      */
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

/** Concatenated raw wire of every OTLP /v1/metrics export seen so far. */
function otlpMetricsWire(seen: Captured[]): string {
  return seen
    .filter((s) => s.path === "/v1/metrics")
    .map((s) => s.body.toString("utf8"))
    .join("\n");
}

/** Bounded poll: true once the OTLP wire carries `name` (the push lane fired). */
async function waitForOtlpMetric(
  seen: Captured[],
  name: string,
  timeoutMs = 8000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (otlpMetricsWire(seen).includes(name)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Fake llama.cpp (instant completion)                                 */
/* ------------------------------------------------------------------ */

function startFakeLlamaCpp(): Promise<{ base: string; close: () => Promise<void> }> {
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
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { completion_tokens: 1 }
          })}\n\n`
        );
        res.write("data: [DONE]\n\n");
        res.end();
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

  llm = await startFakeLlamaCpp();
  journal = new SqliteEventJournal({ file: ":memory:" });
  const policy: PolicyPort = new ConstitutionPolicy(await createConstitutionLoader().load());
  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(2),
      inference: new LlamaCppInferenceAdapter(llm.base),
      clock: new SystemClock(),
      ids: new RandomIdGenerator(),
      // WIRE THE REAL TELEMETRY so the run-lane counters hit the OTel meter —
      // the whole point: the scrape below must see a real, non-mock value.
      telemetry: adapter.telemetry()
    },
    8
  );
  const telemetry = adapter.telemetry();
  const deps: RunRouteDeps = {
    orchestrator,
    validator: new RunRequestValidator(),
    journal,
    policy,
    ...DEFAULTS
  };
  // WIRE EXACTLY AS start.ts DOES — including the metrics handler:
  const metricsHandler = adapter.metricsHandler();
  built = await buildApp({
    rateLimitMaxPerSecond: 500,
    runRoutes: deps,
    telemetry,
    ...(metricsHandler !== undefined ? { metricsHandler } : {})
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

async function postRun(): Promise<number> {
  const res = await fetch(`${base}/api/v1/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "Say hi" }] })
  });
  return res.status;
}

/** Bounded poll: the counter line in the Prometheus scrape, or null. */
async function scrapeCounterLine(name: string, timeoutMs = 8000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${base}/metrics`);
    if (res.status === 200) {
      const body = await res.text();
      const line = body.split("\n").find((l) => l.startsWith(`${name}{`) || l === name);
      if (line !== undefined) return line;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

describe("GET /metrics (real Prometheus exposition, real OTLP sink)", () => {
  it("serves the live cases_runs_requested_total counter after a POST /runs", async () => {
    // The counter increments immediately on admission (run-orchestrator.ts).
    expect(await postRun()).toBe(202);

    const line = await scrapeCounterLine("cases_runs_requested_total");
    expect(line, "cases_runs_requested_total present on the wire").not.toBeNull();
    // Prometheus text form: `cases_runs_requested_total{...} <value>` where the
    // value is a cumulative counter now ≥ 1 (a real measurement, not a mock).
    const value = Number(line!.split(" ").at(-1));
    expect(Number.isFinite(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(1);

    // content-type is Prometheus text/plain (the route hijacks the reply and
    // lets the exporter write it; not Fastify's application/json).
    const head = await fetch(`${base}/metrics`);
    expect(head.status).toBe(200);
    expect((head.headers.get("content-type") ?? "").toLowerCase()).toContain("text/plain");
  }, 20000);

  it("OTLP push lane still exports after a scrape (dual-reader coexistence)", async () => {
    // ADR-0026's crux: one MeterProvider, TWO readers. The periodic OTLP-HTTP
    // push must still fire — the scrape must not have replaced it. The 20 ms
    // reader exports the counter the run-lane just recorded.
    expect(await postRun()).toBe(202);
    const pushed = await waitForOtlpMetric(collector.seen, "cases_runs_requested_total");
    expect(pushed, "OTLP /v1/metrics push carried the counter too").toBe(true);
  }, 20000);
});

describe("GET /metrics when telemetry is off (present but inert)", () => {
  it("answers 200 text/plain with an empty body (no handler wired)", async () => {
    // A shell built with NO metricsHandler (the OTel-off path) keeps the
    // endpoint present so the OpenAPI path set is stable — the body is empty.
    const shell = await buildApp({ rateLimitMaxPerSecond: 500 });
    try {
      const res = await shell.app.inject({ method: "GET", url: "/metrics" });
      expect(res.statusCode).toBe(200);
      expect((res.headers["content-type"] ?? "").toLowerCase()).toContain("text/plain");
      expect(res.payload).toBe("");
    } finally {
      await shell.app.close();
    }
  });
});
