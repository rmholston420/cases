/**
 * Unit tests for LlamaCppInferenceAdapter against a real local HTTP server
 * on loopback (live behavior, no fetch mocks — the user's live-tests rule).
 *
 * Covers: SSE streaming + usage, reasoning_content stripping (ADR-0006
 * invariant), loopback enforcement, ping, model-unavailable, and
 * cancellation.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { LlamaCppInferenceAdapter } from "../../src/slices/run/adapters/llamacpp-inference.js";
import { InferenceError } from "../../src/slices/run/domain/errors.js";
import type { InferenceFrame, InferenceRequest } from "../../src/slices/run/ports/inference.js";

const REQUEST: InferenceRequest = {
  model: "test-model",
  userPrompt: "ping",
  temperature: 0,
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

function frames(): { seen: InferenceFrame[]; onFrame: (f: InferenceFrame) => void } {
  const seen: InferenceFrame[] = [];
  return { seen, onFrame: (f: InferenceFrame) => seen.push(f) };
}

async function sseStream(res: ServerResponse, blocks: string[]): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const block of blocks) {
    res.write(`${block}\n\n`);
  }
  res.end();
}

function sseBlock(data: unknown): string {
  return `data: ${JSON.stringify(data)}`;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s !== undefined) {
      await new Promise((r) => s.close(r));
    }
  }
});

describe("LlamaCppInferenceAdapter", () => {
  it("streams SSE content deltas, parses usage, and returns full text", async () => {
    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          expect(parsed["stream"]).toBe(true);
          expect(parsed["model"]).toBe("test-model");
          void sseStream(res, [
            sseBlock({ choices: [{ delta: { content: "Hel" } }] }),
            sseBlock({ choices: [{ delta: { content: "lo" } }] }),
            sseBlock({
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { completion_tokens: 7 }
            })
          ]);
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const { seen } = frames();
    const result = await adapter.stream(REQUEST, (f) => seen.push(f), new AbortController().signal);

    expect(result.fullText).toBe("Hello");
    expect(result.finishReason).toBe("stop");
    expect(result.tokensUsed).toBe(7);
    expect(seen.map((f) => f.kind)).toEqual(["content", "content", "usage"]);
    expect(seen.map((f) => (f.kind === "content" ? f.text : null))).toEqual(["Hel", "lo", null]);
  });

  it("strips reasoning_content from every frame (ADR-0006 invariant)", async () => {
    const server = createServer((_req, res) => {
      void sseStream(res, [
        sseBlock({
          choices: [{ delta: { reasoning_content: "secret chain of thought", content: "A" } }]
        }),
        sseBlock({
          choices: [{ delta: { reasoning_content: "more hidden", content: "B" } }]
        }),
        sseBlock({ choices: [{ delta: {}, finish_reason: "stop" }] })
      ]);
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const { seen } = frames();
    const result = await adapter.stream(REQUEST, (f) => seen.push(f), new AbortController().signal);

    expect(result.fullText).toBe("AB");
    const serialized = JSON.stringify(seen) + JSON.stringify(result);
    expect(serialized).not.toContain("reasoning_content");
    expect(serialized).not.toContain("secret chain of thought");
    expect(serialized).not.toContain("more hidden");
  });

  it("rejects non-loopback base URLs at construction (ADR-0006)", () => {
    expect(() => new LlamaCppInferenceAdapter("http://example.com:8090")).toThrow(/loopback/);
    expect(() => new LlamaCppInferenceAdapter("http://10.0.0.5:8090")).toThrow(/loopback/);
    expect(() => new LlamaCppInferenceAdapter("not-a-url")).toThrow(/not a valid URL/);
    // loopback variants are accepted
    expect(() => new LlamaCppInferenceAdapter("http://127.0.0.1:8420")).not.toThrow();
    expect(() => new LlamaCppInferenceAdapter("http://localhost:8420")).not.toThrow();
  });

  it("ping returns true on 200, false on 500 or connection failure", async () => {
    const ok = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "m1" }] }));
    });
    servers.push(ok);
    const okBase = await listen(ok);
    expect(await new LlamaCppInferenceAdapter(okBase).ping()).toBe(true);

    const bad = createServer((_req, res) => {
      res.writeHead(500);
      res.end("boom");
    });
    servers.push(bad);
    const badBase = await listen(bad);
    expect(await new LlamaCppInferenceAdapter(badBase).ping()).toBe(false);

    expect(await new LlamaCppInferenceAdapter("http://127.0.0.1:1").ping()).toBe(false);
  });

  it("maps HTTP 404 on chat completions to model-unavailable", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model not found" } }));
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const error = await adapter
      .stream(REQUEST, () => {}, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceError);
    expect((error as InferenceError).code).toBe("model-unavailable");
  });

  it("maps HTTP 500 on chat completions to stream-error", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(500);
      res.end("internal");
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const error = await adapter
      .stream(REQUEST, () => {}, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceError);
    expect((error as InferenceError).code).toBe("stream-error");
  });

  it("aborts on caller signal: the original abort reason propagates", async () => {
    const server = createServer((_req, res) => {
      // Never respond: the caller's abort must end the stream.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: ");
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const controller = new AbortController();
    const marker = new Error("cancelled-by-operator");
    const pending = adapter.stream(REQUEST, () => {}, controller.signal);
    setTimeout(() => controller.abort(marker), 20);
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBe(marker);
  });

  it("does not apply the connect budget to an established stream (header-scoped timer)", async () => {
    // Regression: the connect timeout must expire only when response
    // headers fail to arrive. undici keeps the body tied to the fetch
    // signal, so an unbounded AbortSignal.timeout would abort a healthy
    // stream the moment the budget elapses mid-generation.
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`${sseBlock({ choices: [{ delta: { content: "a" } }] })}\n\n`);
      // 300ms gap — far longer than the 100ms connect budget below.
      setTimeout(() => {
        res.write(`${sseBlock({ choices: [{ delta: { content: "b" } }] })}\n\n`);
        res.write(
          `${sseBlock({
            choices: [{ delta: {}, finish_reason: "stop" }],
            usage: { completion_tokens: 2 }
          })}\n\n`
        );
        res.end();
      }, 300);
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const result = await adapter.stream(
      { ...REQUEST, connectTimeoutMs: 100, streamIdleTimeoutMs: 2000 },
      () => {},
      new AbortController().signal
    );

    expect(result.fullText).toBe("ab");
    expect(result.finishReason).toBe("stop");
  });

  it("still enforces the connect budget when headers never arrive", async () => {
    const server = createServer((_req, _res) => {
      // Accept the connection but never send a response.
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const error = await adapter
      .stream({ ...REQUEST, connectTimeoutMs: 100 }, () => {}, new AbortController().signal)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InferenceError);
    expect((error as InferenceError).code).toBe("connect-timeout");
  });

  it("reports finish_reason length", async () => {
    const server = createServer((_req, res) => {
      void sseStream(res, [
        sseBlock({ choices: [{ delta: { content: "x" } }] }),
        sseBlock({ choices: [{ delta: {}, finish_reason: "length" }] })
      ]);
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const result = await adapter.stream(REQUEST, () => {}, new AbortController().signal);
    expect(result.finishReason).toBe("length");
  });

  it("skips malformed (non-JSON) SSE data lines without failing the stream", async () => {
    // Reliability 5: malformed upstream data must produce a controlled
    // outcome, not a crash. The parser skips non-JSON data payloads
    // (llamacpp-inference.ts handleSSEBlock) — garbage interleaved between
    // valid frames is dropped and the valid content still arrives intact.
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`${sseBlock({ choices: [{ delta: { content: "ok1" } }] })}\n\n`);
      // Malformed: a data: payload that is not valid JSON.
      res.write("data: {this is not valid json\n\n");
      // Malformed: an empty data payload.
      res.write("data: \n\n");
      res.write(`${sseBlock({ choices: [{ delta: { content: "ok2" } }] })}\n\n`);
      res.write(
        `${sseBlock({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: { completion_tokens: 4 }
        })}\n\n`
      );
      res.end();
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const { seen } = frames();
    const result = await adapter.stream(REQUEST, (f) => seen.push(f), new AbortController().signal);

    expect(result.fullText).toBe("ok1ok2");
    expect(result.finishReason).toBe("stop");
    expect(result.tokensUsed).toBe(4);
    // Only the two valid content frames + the usage frame were emitted.
    expect(seen.map((f) => (f.kind === "content" ? f.text : null))).toEqual(["ok1", "ok2", null]);
  });

  it("degrades to an empty result, not an error, when every data line is malformed", async () => {
    // Reliability 5 (controlled failure): a stream carrying no parseable
    // frames is not a crash — it resolves with the default finish reason and
    // empty text (bounded by the idle/overall timers for a live hang).
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: not-json-at-all\n\n");
      res.write("::: upstream garbage, not even a data: line\n\n");
      res.end();
    });
    servers.push(server);
    const base = await listen(server);
    const adapter = new LlamaCppInferenceAdapter(base);

    const { seen } = frames();
    const result = await adapter.stream(REQUEST, (f) => seen.push(f), new AbortController().signal);

    expect(result.fullText).toBe("");
    expect(result.finishReason).toBe("stop");
    expect(result.tokensUsed).toBe(0);
    expect(seen).toEqual([]);
  });
});
