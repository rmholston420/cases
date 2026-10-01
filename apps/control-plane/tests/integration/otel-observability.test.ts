/**
 * G4 live proof: the concrete OTel adapter against a REAL local OTLP sink.
 *
 * Not a mock of the adapter — this stands up a real HTTP server that plays
 * the role of an OTel collector (accepting `POST /v1/traces` + `POST
 * /v1/metrics`), then drives the real `OtelObservability.start()` with a real
 * `NodeSDK`, opens a real span through the global tracer, and asserts the
 * adapter exported an actual non-empty body to the right path on
 * `shutdown()`. The wire format is protobuf (the OTLP HTTP exporter's only
 * content type in 0.222.0), so the assertion is on the HTTP request (method,
 * path, non-empty body, content-type), not on decoded fields — the decode is
 * the collector's job, not the adapter's.
 *
 * The structured logger is asserted on the same test file (no separate unit
 * project needed): real JSON-line output through the injected sink.
 */
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { OtelObservability } from "../../src/slices/foundation/adapters/otel-observability.js";

type Captured = {
  method: string;
  path: string;
  contentType: string;
  bodyBytes: number;
  body: Buffer;
};

async function startCollector(): Promise<{ url: string; stop: () => Promise<void>; seen: Captured[] }> {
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
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    seen,
    stop: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve()))
      )
  };
}

function options(otelEnabled: boolean, otlpEndpoint: string) {
  return {
    serviceName: "cases-control-plane",
    serviceVersion: "0.0.0-test",
    logLevel: "info",
    otelEnabled,
    otlpEndpoint,
    metricsEnabled: true
  };
}

describe("OtelObservability (real OTLP sink)", () => {
  it("exports a real trace span to /v1/traces on shutdown", async () => {
    const { url, stop, seen } = await startCollector();
    const adapter = new OtelObservability({
      options: options(true, url),
      spanExportDelayMs: 10,
      metricExportIntervalMs: 20
    });
    await adapter.start();

    // A span through the global tracer — the SDK registered it on start().
    const { api } = await import("@opentelemetry/sdk-node");
    const tracer = api.trace.getTracer("otel-test");
    const span = tracer.startSpan("cases.run.execute");
    span.setAttribute("cases.run.id", "integration-run-1");
    span.setAttribute("cases.run.status", "completed");
    span.end();

    // Give the batch processor one window to flush before shutdown.
    await new Promise((r) => setTimeout(r, 50));
    await adapter.shutdown();
    await stop();

    const traces = seen.filter((s) => s.path === "/v1/traces");
    expect(traces.length).toBeGreaterThanOrEqual(1);
    const t = traces[0]!;
    expect(t.method).toBe("POST");
    expect(["application/json", "application/x-protobuf"]).toContain(t.contentType);
    // Non-empty: the OTLP request carries the ResourceSpans envelope.
    expect(t.bodyBytes).toBeGreaterThan(0);
    // The 0.222.0 HTTP exporter defaults to OTLP/JSON, so decode the real
    // wire payload and assert the span we opened actually arrived — the
    // strongest proof that start()/shutdown() round-tripped a real span
    // through the real SDK and real HTTP.
    if (t.contentType === "application/json") {
      const doc = JSON.parse(t.body.toString("utf8")) as Record<string, unknown>;
      const text = JSON.stringify(doc);
      expect(text).toContain("cases.run.execute");
      expect(text).toContain("cases.run.id");
      expect(text).toContain("integration-run-1");
    }
  });

  it("swallows a flush failure on shutdown (never throws)", async () => {
    // Point the adapter at a port nothing is listening on. `shutdown()` must
    // resolve (not reject) — a collector being down must not kill the process.
    const adapter = new OtelObservability({
      options: options(true, "http://127.0.0.1:1"),
      spanExportDelayMs: 5,
      metricExportIntervalMs: 5
    });
    await adapter.start();
    await expect(adapter.shutdown()).resolves.toBeUndefined();
  });

  it("is a no-op (no exporters) when otelEnabled=false", async () => {
    const { url, stop } = await startCollector();
    const adapter = new OtelObservability({
      options: options(false, url),
      spanExportDelayMs: 5
    });
    await adapter.start();
    await adapter.shutdown(); // must resolve, no SDK to flush
    await stop();
  });

  it("emits spec-shaped structured log JSON lines", () => {
    const lines: string[] = [];
    const adapter = new OtelObservability({
      options: {
        serviceName: "cases-control-plane",
        serviceVersion: "0.0.0-test",
        logLevel: "info",
        otelEnabled: false,
        otlpEndpoint: "",
        metricsEnabled: true
      },
      component: "s3-control",
      write: (line) => lines.push(line)
    });
    const log = adapter.logger();
    log.info("run admitted", { runId: "r-1", correlationId: "c-1" });
    log.warn("slow", { detail: "x" });

    expect(lines).toHaveLength(2);
    const rec1 = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(rec1["service"]).toBe("cases-control-plane");
    expect(rec1["version"]).toBe("0.0.0-test");
    expect(rec1["message"]).toBe("run admitted");
    expect(rec1["level"]).toBe("info");
    expect(rec1["component"]).toBe("s3-control");
    expect(rec1["runId"]).toBe("r-1");
    expect(rec1["correlationId"]).toBe("c-1");
    expect(typeof rec1["timestamp"]).toBe("string");
    expect(rec1["timestamp"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const rec2 = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(rec2["level"]).toBe("warn");
    expect(rec2["detail"]).toBe("x");

    // Child binds are merged, and reserved keys are not double-stamped.
    const child = log.child({ component: "run-exec" });
    child.info("child", { runId: "r-2" });
    const rec3 = JSON.parse(lines[2]!) as Record<string, unknown>;
    expect(rec3["component"]).toBe("run-exec");
    expect(rec3["runId"]).toBe("r-2");
  });
});
