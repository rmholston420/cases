/**
 * Live integration test for the SSE stream and cancel endpoint
 * (spec §Replay, §Cancellation; live tests over mocks).
 *
 * Real Fastify app on loopback port 8423 → real SQLite journal →
 * real LlamaCppInferenceAdapter → local HTTP server playing llama.cpp
 * with a controllable stream duration. SSE frames are parsed straight
 * off the HTTP response body.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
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
import { SystemClock, RandomIdGenerator } from "../../src/slices/foundation/index.js";
import { RunOrchestrator } from "../../src/slices/run/index.js";
import { SqliteEventJournal, type EventJournalPort } from "@cases/event-journal";

const TEST_HOST = "127.0.0.1";
const API_PORT = 8423; // var/config/ports.json — prometheus (free during tests)
const MODEL = "qwen3.8-27b-code";
const DEFAULTS = {
  defaultModel: MODEL,
  defaultTemperature: RUN_DEFAULT_TEMPERATURE,
  defaultMaxOutputTokens: 4096,
  hardMaxOutputTokens: 8192
} as const;

/**
 * Play llama.cpp with a controllable gap between the first and final
 * chunk: `gapMs` keeps the stream open long enough to attach a client
 * mid-run or to cancel before completion.
 */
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
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
          })
      });
    });
  });
}

interface SseFrame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

/** Parse an SSE body into frames (comment lines → {comment}). */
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
  } finally {
    clearTimeout(timer);
  }
}

async function buildTestApp(
  gapMs: number,
  port: number
): Promise<{
  built: BuiltApp;
  close: () => Promise<void>;
}> {
  const llm = await startFakeLlamaCpp(gapMs);
  const journal: EventJournalPort = new SqliteEventJournal({ file: ":memory:" });
  const policy = new ConstitutionPolicy(await createConstitutionLoader().load());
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
  const deps: RunRouteDeps = {
    orchestrator,
    validator: new RunRequestValidator(),
    journal,
    policy,
    ...DEFAULTS
  };
  const built = await buildApp({ rateLimitMaxPerSecond: 500, runRoutes: deps });
  await built.app.listen({ host: TEST_HOST, port });
  return {
    built,
    close: async () => {
      await built.drainRuns();
      await built.app.close();
      await journal.close();
      await llm.close();
    }
  };
}

async function createRun(base: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "Say hello" }] })
  });
  expect(res.status).toBe(202);
  const body = (await res.json()) as { run: { id: string } };
  return body.run.id;
}

async function waitForStatus(
  base: string,
  runId: string,
  want: string,
  tries = 200
): Promise<boolean> {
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

let app: { built: BuiltApp; close: () => Promise<void> };
let base: string;

beforeAll(async () => {
  // Slow stream (600 ms gap) so cancel and mid-run replay are testable.
  app = await buildTestApp(600, API_PORT);
  base = `http://${TEST_HOST}:${API_PORT}`;
});

afterAll(async () => {
  await app?.close();
});

describe("SSE stream + cancel (live, 127.0.0.1:8423)", () => {
  it("replays a completed run: full AG-UI frame sequence, no duplicates, closes at terminal", async () => {
    const runId = await createRun(base);
    expect(await waitForStatus(base, runId, "completed")).toBe(true);

    const frames = await collectSse(`${base}/api/v1/runs/${runId}/events`);
    const events = frames.filter((f) => f.event !== undefined).map((f) => f.event!);
    const dataEvents = frames.filter((f) => f.data !== undefined);

    expect(events[0]).toBe("RUN_STARTED");
    expect(events).toContain("TEXT_MESSAGE_START");
    expect(events).toContain("TEXT_MESSAGE_CONTENT");
    expect(events).toContain("TEXT_MESSAGE_END");
    expect(events.at(-1)).toBe("RUN_FINISHED");

    // The stream must close right after the terminal frame.
    const lastWithData = dataEvents[dataEvents.length - 1]!;
    expect(lastWithData.event).toBe("RUN_FINISHED");

    // Never duplicates an event id (spec §Replay).
    const ids = frames.filter((f) => f.id !== undefined).map((f) => f.id!);
    expect(new Set(ids).size).toBe(ids.length);

    // Replayed content is intact: "Hello world" across content frames.
    const content = frames
      .filter((f) => f.event === "TEXT_MESSAGE_CONTENT")
      .map((f) => (JSON.parse(f.data!) as { delta: string }).delta)
      .join("");
    expect(content).toBe("Hello world");

    // RUN_FINISHED carries the success outcome.
    const finished = JSON.parse(lastWithData.data!) as { result: { outcome: string } };
    expect(finished.result.outcome).toBe("success");
  }, 20000);

  it("replay with Last-Event-ID resumes after that sequence (no re-send, no gap)", async () => {
    const runId = await createRun(base);
    expect(await waitForStatus(base, runId, "completed")).toBe(true);

    const all = await collectSse(`${base}/api/v1/runs/${runId}/events`);
    const ids = all.filter((f) => f.id !== undefined).map((f) => Number(f.id!));
    const half = ids[Math.floor(ids.length / 2)]!;

    const resumed = await collectSse(`${base}/api/v1/runs/${runId}/events`, {
      "Last-Event-ID": String(half)
    });
    const resumedIds = resumed.filter((f) => f.id !== undefined).map((f) => Number(f.id!));
    expect(resumedIds.length).toBeGreaterThan(0);
    expect(Math.min(...resumedIds)).toBeGreaterThan(half);
    // Exactly the tail of the original stream: same terminal, no overlap.
    expect(resumed.at(-1)!.event).toBe("RUN_FINISHED");
    const overlap = resumedIds.filter((n) => n <= half);
    expect(overlap).toEqual([]);
  }, 20000);

  it("Last-Event-ID beyond the stored end → 416 problem", async () => {
    const runId = await createRun(base);
    expect(await waitForStatus(base, runId, "completed")).toBe(true);
    const res = await fetch(`${base}/api/v1/runs/${runId}/events`, {
      headers: { "Last-Event-ID": "99999" }
    });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { title: string; status: number };
    expect(body).toMatchObject({ title: "Range Not Satisfiable", status: 416 });
  });

  it("unknown run → 404 problem", async () => {
    const res = await fetch(`${base}/api/v1/runs/nope/events`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { title: string };
    expect(body.title).toBe("Not Found");
  });

  it("cancel mid-run → 202, run terminates as cancelled, stream ends with RUN_FINISHED(cancelled)", async () => {
    const runId = await createRun(base);
    // Give the run a head start, then cancel while it is still streaming.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const res = await fetch(`${base}/api/v1/runs/${runId}/cancel`, { method: "POST" });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { run: { id: string; status: string } };
    expect(body.run.id).toBe(runId);

    expect(await waitForStatus(base, runId, "cancelled")).toBe(true);

    const frames = await collectSse(`${base}/api/v1/runs/${runId}/events`);
    const events = frames.filter((f) => f.event !== undefined).map((f) => f.event!);
    expect(events.at(-1)).toBe("RUN_FINISHED");
    const finished = JSON.parse(frames.at(-1)!.data!) as { result: { outcome: string } };
    expect(finished.result.outcome).toBe("cancelled");
  }, 20000);

  it("SSE client disconnect while run is active → run cancelled (disconnect mandate = cancel)", async () => {
    const runId = await createRun(base);
    // Let the run start streaming, then drop the SSE connection mid-run.
    const controller = new AbortController();
    const res = await fetch(`${base}/api/v1/runs/${runId}/events`, {
      signal: controller.signal
    });
    expect(res.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 250)); // mid-stream (gap is 600 ms)
    controller.abort();

    expect(await waitForStatus(base, runId, "cancelled")).toBe(true);
  }, 20000);

  it("cancel of an unknown run → 404; cancel of a terminal run → 409", async () => {
    const res = await fetch(`${base}/api/v1/runs/nope/cancel`, { method: "POST" });
    expect(res.status).toBe(404);

    const runId = await createRun(base);
    expect(await waitForStatus(base, runId, "completed")).toBe(true);
    const res2 = await fetch(`${base}/api/v1/runs/${runId}/cancel`, { method: "POST" });
    expect(res2.status).toBe(409);
    expect(res2.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res2.json()) as { title: string };
    expect(body.title).toBe("Conflict");
  }, 20000);
});
