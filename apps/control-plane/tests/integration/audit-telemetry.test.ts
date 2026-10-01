/**
 * G4c3e live proof: the audit-lane telemetry — a `cases.audit.inspect` span
 * plus the `cases_audit_findings_total` metric — through the REAL Fastify
 * shell with the audit stack wired EXACTLY as start.ts / composition.ts do
 * it, against a REAL local OTLP sink.
 *
 * This is not a mock of the instrumentation. It stands up a real OTLP
 * collector, starts a real `OtelObservability` (real `NodeSDK`), builds the
 * real app shell with real run routes (real SQLite journal, real policy,
 * real LlamaCppInferenceAdapter speaking SSE to a local fake llama.cpp), and
 * wires the S3* terminal audit EXACTLY as composition.ts does:
 *
 *     RunAuditor (pure, application layer)
 *       └─ createTelemetryAuditor(auditor, telemetry)   ← G4c3e decorator
 *            └─ AuditCompletionService
 *                 └─ RunOrchestrator (terminal hook)
 *
 * …so the span + counter are applied at the composition-root seam (the
 * application layer must not import `@cases/observability` — the
 * `core-no-framework` depcruise rule), then drives REAL runs over the
 * loopback socket and asserts the `cases.audit.inspect` span (with the spec's
 * `cases.audit.outcome` attribute) + `cases_audit_findings_total` counter
 * actually reached the wire.
 *
 * What this exercises that a unit test cannot:
 *   - the span opens and closes around the orchestrator's REAL terminal-audit
 *     hook (fired as part of `completed`/`cancelled`/`failed`, line 447/459),
 *     not an isolated `inspectRun` call;
 *   - a CLEAN run audits to `cases.audit.outcome = passed` with
 *     `cases.audit.findings = 0` and fires NO findings counter data point;
 *   - a run whose admitted output budget is below the tokens the LLM actually
 *     emits (check 10) raises a REAL `usage-over-budget` (error) finding →
 *     the span records `outcome = degraded` / `findings = 1` AND the
 *     `cases_audit_findings_total` counter fires once, broken down on the
 *     allow-listed `cases.audit.finding_code` + `cases.audit.finding_severity`
 *     + the run id.
 *
 * The run still COMPLETES (the orchestrator never fails a run on budget —
 * only the audit flags it), so the finding is observable on a `completed`
 * run, matching production where a terminal audit runs after the terminal
 * event is durable.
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
import { createTelemetryAuditor } from "../../src/bootstrap/audit-telemetry.js";
import { RunRequestValidator } from "../../src/bootstrap/run-wire.js";
import type { RunRouteDeps } from "../../src/bootstrap/run-routes.js";
import { InMemoryRunLeaseTable } from "../../src/slices/run/adapters/run-lease-table.js";
import { LlamaCppInferenceAdapter } from "../../src/slices/run/adapters/llamacpp-inference.js";
import { AuditCompletionService, RunAuditor, RunOrchestrator } from "../../src/slices/run/index.js";
import { JournalAlgedonicRaiser } from "../../src/slices/foundation/adapters/journal-algedonic-raiser.js";
import { TelemetryEventJournal } from "../../src/slices/foundation/adapters/telemetry-event-journal.js";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";
import { ReadinessRegistry } from "../../src/slices/foundation/adapters/readiness-registry.js";
import type { ReadinessProbe } from "../../src/slices/foundation/adapters/readiness-registry.js";
import {
  SystemClock,
  RandomIdGenerator,
  READINESS_COMPONENTS,
  type PolicyPort
} from "../../src/slices/foundation/index.js";
import { SqliteEventJournal } from "@cases/event-journal";
import type { Telemetry } from "@cases/observability";

const TEST_HOST = "127.0.0.1";
const API_PORT = 8425; // auxiliary (distinct from http-request's 8423 / sse's 8424)
const MODEL = "qwen3.8-27b-code";
const DEFAULTS = {
  defaultModel: MODEL,
  defaultTemperature: RUN_DEFAULT_TEMPERATURE,
  defaultMaxOutputTokens: 4096,
  hardMaxOutputTokens: 8192
} as const;

/* ------------------------------------------------------------------ */
/* OTLP collector harness (mirrors sse-telemetry / http-request)       */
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

/** Decode one OTLP AnyValue into a JS scalar (string | number | boolean | null). */
function decodeAny(v: Record<string, unknown> | undefined): unknown {
  if (v === undefined) return null;
  return v["stringValue"] ?? v["intValue"] ?? v["boolValue"] ?? v["doubleValue"] ?? null;
}

/**
 * Walk OTLP metrics JSON → all (value, attributes) dataPoints for `name`,
 * across `sum` (counter + up-down counter), `gauge` and `histogram`
 * containers. OTLP proto3 JSON encodes `asDouble` as a raw JSON number and
 * `asInt` as a string, so the value is the field itself — not a `{value}`
 * wrapper.
 */
function metricDataPoints(
  doc: Record<string, unknown>,
  name: string
): { value: number; attrs: Record<string, unknown> }[] {
  const out: { value: number; attrs: Record<string, unknown> }[] = [];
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
            if (num === undefined) continue;
            const attrs: Record<string, unknown> = {};
            for (const a of (dp["attributes"] ?? []) as {
              key: string;
              value: Record<string, unknown>;
            }[]) {
              attrs[a.key] = decodeAny(a.value);
            }
            out.push({ value: Number(num), attrs });
          }
        }
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Fake llama.cpp (mirrors sse-telemetry / http-request)               */
/* ------------------------------------------------------------------ */

/**
 * Streams "Hello world" and reports `completion_tokens: completionTokens`.
 * The reported token count is the ONLY input the run's usage record (and
 * therefore audit check 10) sees, so a run with an admitted budget below
 * `completionTokens` produces a REAL over-budget finding.
 */
function startFakeLlamaCpp(completionTokens: number): Promise<{
  base: string;
  close: () => Promise<void>;
}> {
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
              usage: { completion_tokens: completionTokens }
            })}\n\n`
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }, 60);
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
/* App + observability + audit lifecycle                                */
/* ------------------------------------------------------------------ */

let built: BuiltApp;
let rawJournal: SqliteEventJournal;
let llm: { base: string; close: () => Promise<void> };
let adapter: OtelObservability;
let collector: { url: string; stop: () => Promise<void>; seen: Captured[] };
let base: string;

/** The fixed READINESS_COMPONENTS set, every probe trivially ok. */
function trivialProbes(): ReadinessProbe[] {
  return READINESS_COMPONENTS.map((name) => ({
    name,
    probe: async () => ({ state: "ok" as const })
  }));
}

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

  llm = await startFakeLlamaCpp(2);
  const policy: PolicyPort = new ConstitutionPolicy(await createConstitutionLoader().load());
  const clock = new SystemClock();
  const ids = new RandomIdGenerator();
  const telemetry: Telemetry = adapter.telemetry();

  // --- Wire the audit stack EXACTLY as composition.ts does (ADR-0025). ---
  // G4c3b: the durable journal wrapped in the telemetry decorator (every
  // append emits cases.journal.append). The readiness probe keeps the RAW
  // journal (a read-only lastSequence check — not part of a run trace).
  rawJournal = new SqliteEventJournal({ file: ":memory:" });
  const journal = new TelemetryEventJournal(rawJournal, telemetry);

  // S3* terminal audit + algedonic channel + readiness.
  const readiness = new ReadinessRegistry(trivialProbes());
  const algedonic = new JournalAlgedonicRaiser({
    journal,
    readiness,
    clock,
    ids,
    degradedComponent: "inference",
    policyVersion: () => policy.policyVersion()
  });
  const audit = new AuditCompletionService({
    // G4c3e: the audit-lane telemetry decorator wraps the pure inspector.
    auditor: createTelemetryAuditor(new RunAuditor({ journal, clock }), telemetry),
    journal,
    algedonic,
    clock,
    ids,
    policyVersion: () => policy.policyVersion()
  });

  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(2),
      inference: new LlamaCppInferenceAdapter(llm.base, telemetry),
      clock,
      ids,
      audit,
      telemetry
    },
    8
  );

  // WIRE TELEMETRY EXACTLY AS start.ts / composition.ts DO — the whole point:
  // the run-lane telemetry and the audit-lane telemetry come from the same
  // real Telemetry port, built after observability.start() (ADR-0021).
  const deps: RunRouteDeps = {
    orchestrator,
    validator: new RunRequestValidator(),
    journal,
    policy,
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
  await rawJournal?.close();
  await llm?.close();
  await adapter?.shutdown();
  await collector?.stop();
});

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

/** POST /runs with an optional admitted output budget. */
function createRun(maxOutputTokens?: number): Promise<string> {
  const body: Record<string, unknown> = {
    messages: [{ id: "m1", role: "user", content: "Say hello" }]
  };
  if (maxOutputTokens !== undefined) {
    body["configuration"] = { maxOutputTokens };
  }
  return fetch(`${base}/api/v1/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  }).then(async (res) => {
    expect(res.status).toBe(202);
    const parsed = (await res.json()) as { run: { id: string } };
    return parsed.run.id;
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

describe("Audit telemetry (real runs, real audit stack, real OTLP sink)", () => {
  it("spans a CLEAN run: cases.audit.inspect with run id + outcome=passed + findings=0", async () => {
    // Default budget (4096) >> the LLM's 2 tokens → check 10 passes → the
    // run audits clean.
    const runId = await createRun();
    // The terminal audit hook runs as part of completing the run, so by the
    // time the status reads "completed" the audit (and its span) is already
    // fired.
    expect(await waitForStatus(runId, "completed")).toBe(true);

    const span = await waitForAuditSpan((a) => a["cases.run.id"] === runId);
    expect(span, "cases.audit.inspect span exported for the clean run").not.toBeNull();
    expect(span!.attrs["cases.run.id"]).toBe(runId);
    expect(span!.attrs["cases.audit.outcome"]).toBe("passed");
    expect(Number(span!.attrs["cases.audit.findings"])).toBe(0);

    // A clean run raises no findings → the counter must carry NO data point
    // for this run id.
    const doc = await metricsDoc();
    if (doc !== undefined) {
      const dpts = metricDataPoints(doc, "cases_audit_findings_total");
      expect(dpts.some((dp) => dp.attrs["cases.run.id"] === runId)).toBe(false);
    }
  }, 20000);

  it("over-budget run: REAL usage-over-budget finding → outcome=degraded on the span", async () => {
    // Admitted output budget of 1, but the LLM reports 2 completion tokens →
    // audit check 10 raises a real `usage-over-budget` (error) finding. The
    // run still COMPLETES (the orchestrator never fails on budget — only the
    // audit flags it), so the finding is observable on a completed run.
    const runId = await createRun(1);
    expect(await waitForStatus(runId, "completed")).toBe(true);

    const span = await waitForAuditSpan((a) => a["cases.run.id"] === runId);
    expect(span, "cases.audit.inspect span exported for the over-budget run").not.toBeNull();
    expect(span!.attrs["cases.audit.outcome"]).toBe("degraded");
    expect(Number(span!.attrs["cases.audit.findings"])).toBe(1);
  }, 20000);

  it("fires cases_audit_findings_total once, broken down on finding_code + severity + run id", async () => {
    // Poll until the over-budget run's finding counter data point is on the
    // wire (the previous test's run raised it; the metric reader is 20 ms).
    const doc = await waitForFindingMetric("usage-over-budget", 8000);
    const dpts = metricDataPoints(doc, "cases_audit_findings_total");
    const hit = dpts.find(
      (dp) =>
        dp.attrs["cases.audit.finding_code"] === "usage-over-budget" &&
        dp.attrs["cases.audit.finding_severity"] === "error"
    );
    expect(hit, "usage-over-budget error finding data point on the wire").toBeDefined();
    // The finding is run-scoped (matches the journal lane's convention).
    expect(typeof hit!.attrs["cases.run.id"]).toBe("string");
    expect((hit!.attrs["cases.run.id"] as string).length).toBeGreaterThan(0);
    // One finding raised → the counter value for that attribute set is 1.
    expect(hit!.value).toBe(1);
  }, 20000);

  it("exactly one cases.audit.inspect span per audited run (2 total, no leaks)", async () => {
    // Two runs were audited (clean + over-budget). Each fires its span
    // EXACTLY once — no leaks from the terminal-audit hook.
    const count = await waitForAuditSpanCount(2);
    expect(count).toBe(2);
  }, 20000);
});

/* ------------------------------------------------------------------ */
/* Poll helpers                                                         */
/* ------------------------------------------------------------------ */

function auditSpanCount(doc: Record<string, unknown>): number {
  return spanNames(doc).filter((n) => n === "cases.audit.inspect").length;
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

async function waitForAuditSpan(
  match: (attrs: Record<string, unknown>) => boolean,
  timeoutMs = 6000
): Promise<{ traceId: string; spanId: string; attrs: Record<string, unknown> } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const doc = await tracesDoc();
    if (doc !== undefined) {
      const span = findSpan(doc, "cases.audit.inspect", match);
      if (span !== null) return span;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

async function waitForAuditSpanCount(target: number, timeoutMs = 6000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let count = 0;
  while (Date.now() < deadline) {
    const doc = await tracesDoc();
    if (doc !== undefined) {
      count = auditSpanCount(doc);
      if (count >= target) return count;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return count;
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

/**
 * Bounded poll: the merged metrics document once a `cases_audit_findings_total`
 * data point carries the given `finding_code` attribute.
 */
async function waitForFindingMetric(
  findingCode: string,
  timeoutMs = 6000
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const doc = await metricsDoc();
    if (doc !== undefined) {
      const dpts = metricDataPoints(doc, "cases_audit_findings_total");
      if (dpts.some((dp) => dp.attrs["cases.audit.finding_code"] === findingCode)) {
        return doc;
      }
    }
    if (Date.now() > deadline) {
      throw new Error(`cases_audit_findings_total[${findingCode}] not observed on the wire`);
    }
    await new Promise((r) => setTimeout(r, 40));
  }
}
