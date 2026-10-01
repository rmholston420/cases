/**
 * G4c3b live proof: the journal telemetry decorator's spans + metrics through
 * the REAL `TelemetryEventJournal` wrapping a REAL `InMemoryJournal`, against
 * a REAL local OTLP sink (no fetch mocks — the user's live-tests rule).
 *
 * This is not a mock of the instrumentation. It stands up:
 *   - a real HTTP OTLP collector (captures /v1/traces + /v1/metrics),
 *   - a real `OtelObservability` (real `NodeSDK`),
 *   - a real `InMemoryJournal` as the inner port, wrapped by a real
 *     `TelemetryEventJournal` constructed AFTER `adapter.start()` — the
 *     composition-root ordering (ADR-0021/0022) that binds the instruments
 *     to the live meter.
 * Then it drives real `append()` + a failing `appendExpected()` and asserts
 * the `cases.journal.append` span + `cases_journal_append_*` metrics reached
 * the wire — including the failure path (ERROR span + failures counter).
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import type { DomainEventInput } from "@cases/event-journal";
import { SequenceMismatchError } from "@cases/event-journal";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";
import { TelemetryEventJournal } from "../../src/slices/foundation/adapters/telemetry-event-journal.js";
import { SpanStatusCode } from "@opentelemetry/api";

const POLICY = "cases.dev/v1@0.0.0-test";
const RUN_ID = "7c9e6f2a-1b2c-4d5e-8f6a-0a1b2c3d4e5f";

/** Build a valid `DomainEventInput` for one run (mirrors the producers). */
function input(type: DomainEventInput["type"], data: unknown = {}): DomainEventInput {
  return {
    id: `evt-${RUN_ID}-${type}`,
    time: new Date().toISOString(),
    type,
    subject: RUN_ID,
    dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
    correlationId: RUN_ID,
    runId: RUN_ID,
    policyVersion: POLICY,
    data
  };
}

type Captured = { method: string; path: string; body: Buffer };
const servers: Server[] = [];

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
    for (const ss of (rs["scopeSpans"] ?? []) as Record<string, unknown>[]) {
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

/** Like `findSpan`, but requires a matching attribute key/value. */
function findSpanByAttr(
  doc: Record<string, unknown>,
  name: string,
  attrKey: string,
  attrValue: string
): {
  traceId: string;
  parentSpanId: string;
  status: unknown;
  attrs: Record<string, unknown>;
} | null {
  const resourceSpans = (doc["resourceSpans"] ?? []) as Record<string, unknown>[];
  for (const rs of resourceSpans) {
    for (const ss of (rs["scopeSpans"] ?? []) as Record<string, unknown>[]) {
      for (const sp of (ss["spans"] ?? []) as Record<string, unknown>[]) {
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
        if (attrs[attrKey] === attrValue) {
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
    for (const ss of (rs["scopeSpans"] ?? []) as Record<string, unknown>[])
      for (const sp of (ss["spans"] ?? []) as Record<string, unknown>[])
        names.push(String(sp["name"]));
  }
  return names;
}

function metricNames(doc: Record<string, unknown>): string[] {
  const names: string[] = [];
  for (const rm of (doc["resourceMetrics"] ?? []) as Record<string, unknown>[]) {
    for (const sm of (rm["scopeMetrics"] ?? []) as Record<string, unknown>[])
      for (const m of (sm["metrics"] ?? []) as Record<string, unknown>[])
        names.push(String(m["name"]));
  }
  return names;
}

type Collector = { url: string; stop: () => Promise<void>; seen: Captured[] };

/**
 * Runs `fn` against a real OTLP collector, with the `TelemetryEventJournal`
 * wrapping a real `InMemoryJournal` and constructed AFTER `adapter.start()`
 * (the composition-root ordering that binds instruments to the live meter).
 */
async function withJournalTelemetry(
  fn: (journal: TelemetryEventJournal) => Promise<void>
): Promise<Collector> {
  const collector = await startCollector();
  const adapter = new OtelObservability({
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

  // Composition-root ordering (ADR-0022): wrap the journal AFTER start() so
  // its instruments bind to the live global meter, not a no-op proxy.
  const journal = new TelemetryEventJournal(new InMemoryJournal(), adapter.telemetry());

  try {
    await fn(journal);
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
  for (const s of servers.splice(0)) void s.close();
});

describe("TelemetryEventJournal (real OTLP sink)", () => {
  it("exports a cases.journal.append span + append duration metric on a real append", async () => {
    const collector = await withJournalTelemetry(async (journal) => {
      const stored = await journal.append(input("cases.run.requested.v1"));
      expect(stored.sequence).toBe(1);
      const second = await journal.appendExpected(input("cases.run.admitted.v1"), 1);
      expect(second.sequence).toBe(2);
    });

    const traces = collector.seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const doc = JSON.parse(traces[0]!.body.toString("utf8")) as Record<string, unknown>;
    // Two real appends → two spans (the decorator wraps both append and
    // appendExpected with the same spec span name).
    expect(spanNames(doc).filter((n) => n === "cases.journal.append").length).toBe(2);

    const span = findSpan(doc, "cases.journal.append");
    expect(span, "journal.append span exported").not.toBeNull();
    // Top-level (no run span in this harness) — the decorator is self-contained.
    expect(span!.parentSpanId).toBe("");
    // Real labels from the event: run id, event type, and the sequence the
    // journal assigned (read off the stored event, not the input).
    expect(span!.attrs["cases.run.id"]).toBe(RUN_ID);
    expect(span!.attrs["cases.event.type"]).toBe("cases.run.requested.v1");
    expect(span!.attrs["cases.event.sequence"]).toBe(1);
    expect(span!.traceId).toMatch(/^[0-9a-f]{32}$/);

    const metrics = collector.seen.filter((s) => s.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const mdoc = JSON.parse(metrics[0]!.body.toString("utf8")) as Record<string, unknown>;
    expect(metricNames(mdoc)).toContain("cases_journal_append_duration_seconds");
    // A real measurement reached the wire: the run id is a metric attribute
    // value, proving the histogram recorded with the correct label.
    expect(metrics[0]!.body.toString("utf8")).toContain(RUN_ID);
  });

  it("emits an ERROR span + the failures counter when an append fails", async () => {
    const collector = await withJournalTelemetry(async (journal) => {
      await journal.append(input("cases.run.requested.v1"));
      // Stale expected sequence (2, but the run is at 1) → SequenceMismatchError.
      await expect(journal.appendExpected(input("cases.run.admitted.v1"), 2)).rejects.toThrow(
        SequenceMismatchError
      );
    });

    const traces = collector.seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const doc = JSON.parse(traces[0]!.body.toString("utf8")) as Record<string, unknown>;
    const failed = findSpanByAttr(
      doc,
      "cases.journal.append",
      "cases.event.type",
      "cases.run.admitted.v1"
    );
    expect(failed, "failing journal.append span exported").not.toBeNull();
    expect((failed!.status as { code?: unknown })?.code).toBe(SpanStatusCode.ERROR);

    const metrics = collector.seen.filter((s) => s.path === "/v1/metrics");
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    const mdoc = JSON.parse(metrics[0]!.body.toString("utf8")) as Record<string, unknown>;
    expect(metricNames(mdoc)).toContain("cases_journal_append_failures_total");
    // The failure is labelled by run id so dashboards can isolate per-run.
    expect(metrics[0]!.body.toString("utf8")).toContain(RUN_ID);
  });
});
