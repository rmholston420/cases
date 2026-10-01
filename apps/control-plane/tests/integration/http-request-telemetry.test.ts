/**
 * G4c3c live proof: the HTTP request span (`cases.http.request`) through the
 * REAL Fastify shell with telemetry wired EXACTLY as start.ts does it
 * (`buildApp({ telemetry: adapter.telemetry() })`), against a REAL local OTLP
 * sink.
 *
 * This is not a mock of the instrumentation. It stands up a real OTLP
 * collector, starts a real `OtelObservability` (real `NodeSDK`), builds the
 * real app shell with real run routes (real SQLite journal, real policy, real
 * LlamaCppInferenceAdapter speaking SSE to a local fake llama.cpp), then drives
 * REAL HTTP requests over the loopback socket and asserts the `cases.http.request`
 * span actually reached the wire (method / route / run-id correlation / status
 * code). The wire is OTLP/JSON (0.222.0 default), so the assertions decode the
 * real payload.
 *
 * What this exercises that a unit test cannot:
 *   - the span opens in the `onRequest` hook and closes off the raw response's
 *     `close` event (NOT Fastify's `onResponse`, which the hijacked SSE route
 *     bypasses) — so the span spans the full request lifecycle;
 *   - `cases.run.id` correlation is resolved centrally from the route params;
 *   - the 404 path (no matched route → no `http.route` attribute, `routeOptions`
 *     undefined) still produces a span with the right status code.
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
import { RunOrchestrator, type InferencePort } from "../../src/slices/run/index.js";
import { SqliteEventJournal, type EventJournalPort } from "@cases/event-journal";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";

const TEST_HOST = "127.0.0.1";
const API_PORT = 8423; // auxiliary (distinct from run-endpoints' 8422)
const MODEL = "qwen3.8-27b-code";
const DEFAULTS = {
  defaultModel: MODEL,
  defaultTemperature: RUN_DEFAULT_TEMPERATURE,
  defaultMaxOutputTokens: 4096,
  hardMaxOutputTokens: 8192
} as const;

/* ------------------------------------------------------------------ */
/* OTLP collector harness (mirrors run-orchestrator-telemetry)         */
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

/* ------------------------------------------------------------------ */
/* Fake llama.cpp (mirrors run-endpoints.test.ts)                      */
/* ------------------------------------------------------------------ */

function startFakeLlamaCpp(delayMs: number): Promise<{ base: string; close: () => Promise<void> }> {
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
        setTimeout(() => {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { completion_tokens: 1 }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, delayMs);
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
let policy: PolicyPort;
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

  llm = await startFakeLlamaCpp(30);
  journal = new SqliteEventJournal({ file: ":memory:" });
  policy = new ConstitutionPolicy(await createConstitutionLoader().load());
  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(2),
      inference: new LlamaCppInferenceAdapter(llm.base) satisfies InferencePort,
      clock: new SystemClock(),
      ids: new RandomIdGenerator()
    },
    8
  );
  const deps: RunRouteDeps = {
    orchestrator,
    validator: new RunRequestValidator(),
    journal,
    policy,
    ...DEFAULTS
  };
  // WIRE TELEMETRY EXACTLY AS start.ts DOES — the whole point of this test.
  built = await buildApp({
    rateLimitMaxPerSecond: 500,
    runRoutes: deps,
    telemetry: adapter.telemetry()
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

describe("cases.http.request span (real HTTP, real OTLP sink)", () => {
  it("spans a successful POST /runs → 202 with method + route", async () => {
    const res = await fetch(`${base}/api/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "Say hello" }] })
    });
    expect(res.status).toBe(202);
    await res.json();

    const span = await waitForHttpSpan(
      (a) => a["http.method"] === "POST" && a["http.response.status_code"] === 202
    );
    expect(span, "POST 202 span exported").not.toBeNull();
    expect(span!.attrs["http.route"]).toBe("/api/v1/runs");
    expect(span!.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  it("spans GET /runs/:runId → 200 and carries cases.run.id correlation", async () => {
    // Create a run (returns immediately) and read it back by id.
    const create = await fetch(`${base}/api/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "hi" }] })
    });
    expect(create.status).toBe(202);
    const { run } = (await create.json()) as { run: { id: string } };
    const runId = run.id;

    const res = await fetch(`${base}/api/v1/runs/${runId}`);
    expect(res.status).toBe(200);
    const record = (await res.json()) as { id: string };
    expect(record.id).toBe(runId);

    // The read span must carry the run id — resolved centrally from route params.
    const span = await waitForHttpSpan((a) => a["cases.run.id"] === runId);
    expect(span, "GET run span with cases.run.id").not.toBeNull();
    expect(span!.attrs["cases.run.id"]).toBe(runId);
    expect(span!.attrs["http.method"]).toBe("GET");
    expect(span!.attrs["http.route"]).toBe("/api/v1/runs/:runId");
    expect(span!.attrs["http.response.status_code"]).toBe(200);
  });

  it("spans an unknown-route 404 with no http.route (routeOptions undefined)", async () => {
    // A URL matching NO registered route → Fastify's notFoundHandler (not a
    // handler 404). `request.routeOptions` is undefined here, so we emit no
    // http.route (bounded cardinality) — the 404 is still spanned.
    const res = await fetch(`${base}/api/v1/definitely-not-a-route`);
    expect(res.status).toBe(404);
    await res.json();

    const notFound = await waitForHttpSpan((a) => a["http.response.status_code"] === 404);
    expect(notFound, "404 span exported").not.toBeNull();
    expect(notFound!.attrs["http.method"]).toBe("GET");
    // No matched route → we deliberately emit NO http.route (bounded cardinality).
    expect(notFound!.attrs["http.route"]).toBeUndefined();
  });

  it("spans a handler 404 (matched route) WITH http.route", async () => {
    // A URL that MATCHES /api/v1/runs/:runId but whose handler throws
    // RunNotFoundError → the 404 carries the route template (low cardinality),
    // unlike the unknown-route case above.
    const res = await fetch(`${base}/api/v1/runs/does-not-exist`);
    expect(res.status).toBe(404);
    await res.json();

    const span = await waitForHttpSpan(
      (a) => a["http.response.status_code"] === 404 && a["cases.run.id"] === "does-not-exist"
    );
    expect(span, "handler-404 span exported").not.toBeNull();
    expect(span!.attrs["http.route"]).toBe("/api/v1/runs/:runId");
    expect(span!.attrs["cases.run.id"]).toBe("does-not-exist");
  });

  it("every observed request produced exactly one closed cases.http.request span", async () => {
    // 5 requests total across the suite (1×POST 202, 1×POST 202 create + 1×GET
    // 200, 1×GET unknown-route 404, 1×GET handler-404). Each must be exactly
    // one span — no leaks (esp. no un-closed span from a hijacked/SSE path, of
    // which there is none here).
    const count = await waitForHttpSpanCount(5);
    expect(count).toBe(5);
  });
});

/* ------------------------------------------------------------------ */
/* Helpers                                                              */
/* ------------------------------------------------------------------ */

function httpSpanCount(doc: Record<string, unknown>): number {
  return spanNames(doc).filter((n) => n === "cases.http.request").length;
}

/** Bounded poll: wait for a merged trace document (≥1 export) or a deadline. */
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

/**
 * Poll until a `cases.http.request` span matching `match` has been exported
 * (the batch processor coalesces spans, so the most recent request's span may
 * lag the first export). Resolves with the span, or null on deadline.
 */
async function waitForHttpSpan(
  match: (attrs: Record<string, unknown>) => boolean,
  timeoutMs = 4000
): Promise<{ traceId: string; spanId: string; attrs: Record<string, unknown> } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await tracesDoc();
    if (doc !== undefined) {
      const span = findSpan(doc, "cases.http.request", match);
      if (span !== null) return span;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

/** Poll until the total `cases.http.request` span count reaches `target`. */
async function waitForHttpSpanCount(target: number, timeoutMs = 4000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < deadline) {
    const doc = await tracesDoc();
    if (doc !== undefined) {
      count = httpSpanCount(doc);
      if (count >= target) return count;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return count;
}
