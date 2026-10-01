/**
 * CASES live smoke test (spec Required Agent Deliverables: "Live llama.cpp
 * smoke test"; Slice 1 DoD: "A live run completes end to end").
 *
 * Unlike the unit/integration suites (in-process, mocked LLM), this hits a
 * REAL running stack over the network:
 *
 *   1. control plane  `GET /healthz`                       (liveness)
 *   2. LLM            `GET <llm>/models`                    (inference reachable)
 *   3. a live run     `POST /api/v1/runs` + SSE stream       (end-to-end, real tokens)
 *   4. replay         `GET /api/v1/runs/:id/events`          (durable journal, real)
 *
 * It exercises the full driving path against a real llama.cpp server — the
 * only layer the suites cannot. Run it with `pnpm smoke:live` once the stack
 * is up (`pnpm dev`), or pointed at a remote instance via CASES_BASE_URL.
 *
 * Config (env):
 *   CASES_BASE_URL     control plane base   (default http://127.0.0.1:8420)
 *   CASES_LLM_BASE_URL inference base       (default http://127.0.0.1:8090)
 *   CASES_SMOKE_TIMEOUT_MS  run timeout      (default 300000)
 *
 * Exit 0 when every check passes, 1 otherwise.
 */
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
const BASE_URL = (process.env["CASES_BASE_URL"] ?? "http://127.0.0.1:8420").replace(/\/$/, "");
const LLM_BASE_URL = (process.env["CASES_LLM_BASE_URL"] ?? "http://127.0.0.1:8090").replace(
  /\/$/,
  ""
);
const TIMEOUT_MS = Number(process.env["CASES_SMOKE_TIMEOUT_MS"] ?? "300000");
const PROMPT = "Reply with exactly the single word: pong";
const MODEL = process.env["CASES_SMOKE_MODEL"] ?? "qwen3.8-27b-code";

// ---------------------------------------------------------------------------
// Result reporting
// ---------------------------------------------------------------------------
interface CheckResult {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly durationMs: number;
}

const results: CheckResult[] = [];
function record(name: string, ok: boolean, detail: string, startedAt: number): void {
  results.push({ name, ok, detail, durationMs: Math.round(performance.now() - startedAt) });
  const mark = ok ? "PASS" : "FAIL";
  console.log(`  ${mark}  ${name}  (${results[results.length - 1]!.durationMs} ms)  ${detail}`);
}

// ---------------------------------------------------------------------------
// Check 1 — control-plane liveness
// ---------------------------------------------------------------------------
async function checkHealth(): Promise<boolean> {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE_URL}/healthz`);
    const body = await res.text();
    const ok = res.status === 200;
    record("control-plane healthz", ok, `HTTP ${res.status} ${body.slice(0, 80)}`, t0);
    return ok;
  } catch (err) {
    record(
      "control-plane healthz",
      false,
      `unreachable: ${err instanceof Error ? err.message : String(err)}`,
      t0
    );
    return false;
  }
}

// ---------------------------------------------------------------------------
// Check 2 — inference adapter reachable
// ---------------------------------------------------------------------------
async function checkLlm(): Promise<{ ok: boolean; model: string | undefined }> {
  const t0 = performance.now();
  try {
    const res = await fetch(`${LLM_BASE_URL}/models`);
    if (res.status !== 200) {
      record("llm /models", false, `HTTP ${res.status}`, t0);
      return { ok: false, model: undefined };
    }
    const body = (await res.json()) as { data?: Array<{ id: string }> };
    const models = (body.data ?? []).map((m) => m.id);
    const known = models.includes(MODEL);
    // Reachable is the hard requirement; a model-id mismatch is a warning
    // (the configured default may differ from CASES_SMOKE_MODEL).
    record(
      "llm /models",
      true,
      `reachable; ${models.length} model(s): ${models.join(", ").slice(0, 100)}${known ? "" : ` (configured "${MODEL}" not listed — using server default)`}`,
      t0
    );
    return { ok: true, model: known ? MODEL : undefined };
  } catch (err) {
    record(
      "llm /models",
      false,
      `unreachable: ${err instanceof Error ? err.message : String(err)}`,
      t0
    );
    return { ok: false, model: undefined };
  }
}

// ---------------------------------------------------------------------------
// Check 3 — live run over SSE (real tokens from llama.cpp)
// ---------------------------------------------------------------------------
interface SseOutcome {
  readonly events: string[];
  readonly text: string;
  readonly terminal: "RUN_FINISHED" | "RUN_ERROR" | "timeout";
  readonly error?: string;
}

/**
 * Read an SSE stream to a terminal frame. Uses a raw TCP GET (not fetch) so
 * we can parse `event:`/`data:` frames as they arrive and stop at the
 * terminal event — fetch's body reader would need the same manual framing
 * anyway.
 */
async function openSse(path: string, timeoutMs: number): Promise<SseOutcome> {
  const url = new URL(BASE_URL + path);
  const host = url.hostname;
  const port = Number(url.port || 80);
  const pathAndQuery = url.pathname + url.search;

  const { connect } = await import("node:net");
  return new Promise<SseOutcome>((resolve) => {
    let settled = false;
    let buf = "";
    const events: string[] = [];
    let text = "";
    let terminal: SseOutcome["terminal"] = "timeout";
    let error: string | undefined;

    const finish = (outcome: SseOutcome): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(outcome);
    };

    const socket = connect({ host, port });
    const timer = setTimeout(() => finish({ events, text, terminal }), timeoutMs);

    socket.once("error", (err: Error) => {
      clearTimeout(timer);
      error = err.message;
      finish({ events, text, terminal, error });
    });

    socket.write(
      `GET ${pathAndQuery} HTTP/1.1\r\nhost: ${host}:${port}\r\naccept: text/event-stream\r\nconnection: close\r\n\r\n`
    );

    socket.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      // Split complete frames on the blank line (SSE delimiter).
      let sep;
      while ((sep = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        if (!frame.trim()) continue;
        let event = "message";
        let data = "";
        for (const line of frame.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data += (data ? "" : "") + line.slice(5).trim();
        }
        events.push(event);
        if (data) {
          try {
            const payload = JSON.parse(data) as { delta?: string; message?: string; code?: string };
            if (event === "TEXT_MESSAGE_CONTENT" && typeof payload.delta === "string") {
              text += payload.delta;
            }
            if (event === "RUN_FINISHED") {
              terminal = "RUN_FINISHED";
              clearTimeout(timer);
              finish({ events, text, terminal });
              return;
            }
            if (event === "RUN_ERROR") {
              terminal = "RUN_ERROR";
              error = payload.message ?? "unknown error";
              if (payload.code) error = `${payload.code}: ${error}`;
              clearTimeout(timer);
              finish({ events, text, terminal, error });
              return;
            }
          } catch {
            // Non-JSON frame (heartbeat comment) — ignore.
          }
        }
      }
    });

    socket.on("close", () => {
      // Server ended the stream without a parsed terminal frame.
      if (terminal === "timeout") terminal = "RUN_FINISHED";
      clearTimeout(timer);
      finish({ events, text, terminal });
    });
  });
}

async function checkLiveRun(model: string | undefined): Promise<string | undefined> {
  const t0 = performance.now();
  try {
    const res = await fetch(`${BASE_URL}/api/v1/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ id: `msg-${Date.now()}`, role: "user", content: PROMPT }],
        ...(model !== undefined ? { configuration: { model } } : {})
      })
    });
    if (res.status !== 202) {
      record("POST /runs", false, `HTTP ${res.status} (expected 202)`, t0);
      return undefined;
    }
    const created = (await res.json()) as {
      run?: { id?: string; status?: string };
      queued?: boolean;
    };
    const runId = created.run?.id;
    if (runId === undefined) {
      record(
        "POST /runs",
        false,
        `202 but no run.id: ${JSON.stringify(created).slice(0, 120)}`,
        t0
      );
      return undefined;
    }
    record(
      "POST /runs",
      true,
      `run ${runId} ${created.run?.status ?? ""} queued=${created.queued}`,
      t0
    );

    // Stream to a terminal frame.
    const sseT0 = performance.now();
    const outcome = await openSse(`/api/v1/runs/${runId}/events`, TIMEOUT_MS);
    const sseMs = Math.round(performance.now() - sseT0);
    const contentFrames = outcome.events.filter((e) => e === "TEXT_MESSAGE_CONTENT").length;

    if (outcome.terminal === "RUN_FINISHED" && contentFrames > 0) {
      record(
        "SSE run stream",
        true,
        `RUN_FINISHED after ${sseMs} ms; ${contentFrames} content frame(s); ${outcome.text.length} char(s): "${outcome.text.slice(0, 60)}"`,
        sseT0
      );
    } else if (outcome.terminal === "RUN_ERROR") {
      record("SSE run stream", false, `RUN_ERROR: ${outcome.error}`, sseT0);
    } else {
      record(
        "SSE run stream",
        false,
        `timeout after ${sseMs} ms; ${outcome.events.length} frame(s)`,
        sseT0
      );
    }
    return runId;
  } catch (err) {
    record("POST /runs", false, `error: ${err instanceof Error ? err.message : String(err)}`, t0);
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Check 4 — replay from the durable journal
// ---------------------------------------------------------------------------
async function checkReplay(runId: string): Promise<void> {
  const t0 = performance.now();
  try {
    // A fresh GET on the events endpoint replays the full stored event list
    // (the run is terminal, so it ends immediately at the terminal frame).
    const outcome = await openSse(`/api/v1/runs/${runId}/events`, 30_000);
    const ok = outcome.terminal === "RUN_FINISHED" && outcome.events.length > 0;
    record(
      "journal replay",
      ok,
      `${outcome.events.length} frame(s) replayed; terminal ${outcome.terminal}; ${outcome.text.length} char(s) reconstructed`,
      t0
    );
  } catch (err) {
    record(
      "journal replay",
      false,
      `error: ${err instanceof Error ? err.message : String(err)}`,
      t0
    );
  }
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  console.log("CASES live smoke test");
  console.log(`  control plane : ${BASE_URL}`);
  console.log(`  inference     : ${LLM_BASE_URL} (model ${MODEL})`);
  console.log(`  prompt        : "${PROMPT}"`);
  console.log("");

  const health = await checkHealth();
  if (!health) {
    console.log("\nControl plane is not reachable — the remaining checks cannot run.");
    console.log("Start the stack first: pnpm dev   (or set CASES_BASE_URL).");
    await finish();
    return;
  }

  const llm = await checkLlm();
  if (!llm.ok) {
    console.log("\nInference adapter is not reachable — the live run cannot complete.");
    console.log("Start llama.cpp, or set CASES_LLM_BASE_URL.");
    await finish();
    return;
  }

  const runId = await checkLiveRun(llm.model);
  if (runId !== undefined) {
    await checkReplay(runId);
  }

  await finish();
}

async function finish(): Promise<void> {
  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const digest = createHash("sha256")
    .update(JSON.stringify(results.map((r) => [r.name, r.ok])))
    .digest("hex");
  console.log("");
  console.log(`  ${"─".repeat(56)}`);
  console.log(`  ${passed} passed, ${failed} failed   (digest sha256:${digest.slice(0, 16)}…)`);
  console.log(`  ${"─".repeat(56)}`);
  console.log(failed === 0 ? "SMOKE: PASS" : "SMOKE: FAIL");
  process.exit(failed === 0 ? 0 : 1);
}

void main();
