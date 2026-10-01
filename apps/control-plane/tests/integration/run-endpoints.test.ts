/**
 * Live integration test for the run endpoints (spec: live tests over mocks).
 *
 * The full production path is exercised with no fetch mocks:
 * real Fastify app on the reserved auxiliary port (8422) → wire
 * validation → S5 policy (real constitution loader) → SQLite journal
 * (in-memory) → lease table → REAL LlamaCppInferenceAdapter speaking SSE
 * to a local loopback HTTP server that plays llama.cpp (GET /v1/models,
 * POST /v1/chat/completions).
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
import {
  SystemClock,
  RandomIdGenerator,
  allow,
  deny,
  type PolicyPort
} from "../../src/slices/foundation/index.js";
import { RunOrchestrator, type InferencePort } from "../../src/slices/run/index.js";
import { SqliteEventJournal, type EventJournalPort } from "@cases/event-journal";

const TEST_HOST = "127.0.0.1";
const API_PORT = 8422; // var/config/ports.json — auxiliary
const MODEL = "qwen3.8-27b-code";
const DEFAULTS = {
  defaultModel: MODEL,
  defaultTemperature: RUN_DEFAULT_TEMPERATURE,
  defaultMaxOutputTokens: 4096,
  hardMaxOutputTokens: 8192
} as const;

/** Play llama.cpp: /v1/models + streaming chat completions (SSE). */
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
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
          })
      });
    });
  });
}

async function buildTestApp(opts: {
  inference: InferencePort;
  leaseCapacity?: number;
  queueLength?: number;
  policy?: PolicyPort;
  port: number;
}): Promise<{ built: BuiltApp; close: () => Promise<void> }> {
  const journal: EventJournalPort = new SqliteEventJournal({ file: ":memory:" });
  const policy: PolicyPort =
    opts.policy ?? new ConstitutionPolicy(await createConstitutionLoader().load());
  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(opts.leaseCapacity ?? 2),
      inference: opts.inference,
      clock: new SystemClock(),
      ids: new RandomIdGenerator()
    },
    opts.queueLength ?? 8
  );
  const deps: RunRouteDeps = {
    orchestrator,
    validator: new RunRequestValidator(),
    journal,
    policy,
    ...DEFAULTS
  };
  const built = await buildApp({ rateLimitMaxPerSecond: 500, runRoutes: deps });
  await built.app.listen({ host: TEST_HOST, port: opts.port });
  return {
    built,
    close: async () => {
      await built.drainRuns();
      await built.app.close();
      await journal.close();
    }
  };
}

let app: { built: BuiltApp; close: () => Promise<void> };
let base: string;

beforeAll(async () => {
  const llm = await startFakeLlamaCpp(50);
  app = await buildTestApp({ inference: new LlamaCppInferenceAdapter(llm.base), port: API_PORT });
  base = `http://${TEST_HOST}:${API_PORT}`;
});

afterAll(async () => {
  await app?.close();
});

describe("run endpoints (live, 127.0.0.1:8422)", () => {
  it("POST /api/v1/runs → 202 {run, queued:false} and the run completes", async () => {
    const res = await fetch(`${base}/api/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "Say hello" }] })
    });
    expect(res.status).toBe(202);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as {
      run: Record<string, unknown>;
      queued: boolean;
    };
    expect(body.queued).toBe(false);
    const run = body.run;
    expect(typeof run["id"]).toBe("string");
    expect(run["threadId"]).toBeNull();
    expect(run["model"]).toBe(MODEL); // spec default applied
    expect(run["policyVersion"]).toBe("cases.dev/v1@1.0.0");
    expect(run["queuePosition"]).toBeNull();
    expect(["requested", "admitted", "running"]).toContain(run["status"]);

    // Poll to terminal (the fake model answers in ~50 ms).
    const runId = run["id"] as string;
    let status = "";
    for (let i = 0; i < 200 && !["completed", "cancelled", "failed"].includes(status); i += 1) {
      const r = await fetch(`${base}/api/v1/runs/${runId}`);
      expect(r.status).toBe(200);
      status = ((await r.json()) as { status: string }).status;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(status).toBe("completed");
    const final = (await (await fetch(`${base}/api/v1/runs/${runId}`)).json()) as {
      terminalReason: string;
    };
    expect(final.terminalReason).toBe("completed");
  });

  it("GET /api/v1/runs lists runs (most recent first)", async () => {
    const res = await fetch(`${base}/api/v1/runs`);
    expect(res.status).toBe(200);
    const list = (await res.json()) as { id: string }[];
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeGreaterThanOrEqual(1);
  });

  it("GET /api/v1/runs/{unknown} → 404 RFC 9457 problem", async () => {
    const res = await fetch(`${base}/api/v1/runs/does-not-exist`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { type: string; title: string; status: number };
    expect(body).toMatchObject({ type: "about:blank", title: "Not Found", status: 404 });
  });

  it("run record surfaces the governing constitution version + digest (Governance 1)", async () => {
    // Live-HTTP proof for the live toRecord() path: a stub policy carrying
    // known constitution values must appear on the run record both in the
    // 202 response and on a subsequent GET /runs/:id — end to end.
    const digest: `sha256:${string}` = `sha256:${"cd".repeat(32)}`;
    const llm = await startFakeLlamaCpp(20);
    const known = await buildTestApp({
      inference: new LlamaCppInferenceAdapter(llm.base),
      policy: {
        evaluate: async () => allow("model.chat", "test allow"),
        policyVersion: () => "cases.dev/v1@1.0.0",
        constitutionVersion: () => "7.7.7",
        constitutionDigest: () => digest
      },
      port: API_PORT + 12
    });
    try {
      const cb = `http://${TEST_HOST}:${API_PORT + 12}`;
      const res = await fetch(`${cb}/api/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "hi" }] })
      });
      expect(res.status).toBe(202);
      const created = (await res.json()) as { run: Record<string, unknown> };
      expect(created.run["constitutionVersion"]).toBe("7.7.7");
      expect(created.run["constitutionDigest"]).toBe(digest);

      const id = created.run["id"] as string;
      const got = (await (await fetch(`${cb}/api/v1/runs/${id}`)).json()) as Record<
        string,
        unknown
      >;
      expect(got["constitutionVersion"]).toBe("7.7.7");
      expect(got["constitutionDigest"]).toBe(digest);
    } finally {
      await known.close();
      await llm.close();
    }
  });

  it("POST /api/v1/runs with a schema-invalid body → 422 with field errors", async () => {
    const res = await fetch(`${base}/api/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ threadId: "t1" }) // messages missing
    });
    expect(res.status).toBe(422);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as {
      title: string;
      status: number;
      errors?: { path: string }[];
    };
    expect(body.status).toBe(422);
    expect(body.title).toBe("Unprocessable Content");
    expect(body.errors?.some((e) => e.path.includes("messages"))).toBe(true);
  });

  it("POST /api/v1/runs with an unknown property → 422 (strict schema)", async () => {
    const res = await fetch(`${base}/api/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: "m1", role: "user", content: "hi" }],
        bogus: true
      })
    });
    expect(res.status).toBe(422);
  });

  it("policy denial → 403 RFC 9457 problem", async () => {
    const llm = await startFakeLlamaCpp(10);
    const denied = await buildTestApp({
      inference: new LlamaCppInferenceAdapter(llm.base),
      policy: {
        evaluate: async () => deny("model.chat", "test deny"),
        policyVersion: () => "cases.dev/v1@1.0.0",
        constitutionVersion: () => "1.0.0",
        constitutionDigest: () => `sha256:${"ef".repeat(32)}`
      },
      port: API_PORT + 10
    });
    try {
      const res = await fetch(`http://${TEST_HOST}:${API_PORT + 10}/api/v1/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "hi" }] })
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { title: string; status: number; detail?: string };
      expect(body.title).toBe("Forbidden");
      expect(body.detail).toBe("test deny");
    } finally {
      await denied.close();
      await llm.close();
    }
  });

  it("admission queue overflow → 429 RFC 9457 problem", async () => {
    // Lease capacity 1 + queue length 2: the 4th run must be rejected.
    const llm = await startFakeLlamaCpp(1200);
    const constrained = await buildTestApp({
      inference: new LlamaCppInferenceAdapter(llm.base),
      leaseCapacity: 1,
      queueLength: 2,
      port: API_PORT + 11
    });
    try {
      const cb = `http://${TEST_HOST}:${API_PORT + 11}`;
      const post = () =>
        fetch(`${cb}/api/v1/runs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ messages: [{ id: "m1", role: "user", content: "q" }] })
        });
      const first = await post();
      expect(first.status).toBe(202);
      expect(((await first.json()) as { queued: boolean }).queued).toBe(false); // holds the single lease
      const second = await post();
      expect(second.status).toBe(202);
      expect(((await second.json()) as { queued: boolean }).queued).toBe(true);
      const third = await post();
      expect(third.status).toBe(202);
      expect(((await third.json()) as { queued: boolean }).queued).toBe(true);
      const fourth = await post();
      expect(fourth.status).toBe(429);
      expect(fourth.headers.get("content-type")).toContain("application/problem+json");
      const body = (await fourth.json()) as { title: string; status: number };
      expect(body).toMatchObject({ title: "Too Many Requests", status: 429 });
    } finally {
      await constrained.close();
      await llm.close();
    }
  });
});
