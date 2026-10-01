# CASES Slice 1 — Live Model Smoke Report

**Generated:** 2026-10-01 · `pnpm smoke:live` (`evals/runners/live-smoke.ts`)
**Plane:** `http://127.0.0.1:8420` (running control plane, real process + real journal)
**Inference:** `http://127.0.0.1:8090` · model `qwen3.8-27b-code` (llama.cpp, GPU)
**Prompt:** `Reply with exactly the single word: pong`

This is a **live** proof — a real control plane process, a real durable journal,
and a real GPU model — not a mock. It exercises the full vertical slice:
admission → run → SSE stream → journal → replay.

---

## Result

```
CASES live smoke test
  control plane : http://127.0.0.1:8420
  inference     : http://127.0.0.1:8090 (model qwen3.8-27b-code)
  prompt        : "Reply with exactly the single word: pong"

  PASS  control-plane healthz  (18 ms)  HTTP 200 {"status":"ok"}
  PASS  llm /models  (2 ms)  reachable; 1 model(s): qwen3.8-27b-code
  PASS  POST /runs  (3 ms)  run fed273a4-eae3-4339-b580-76bf17c3365d running queued=false
  PASS  SSE run stream  (5252 ms)  RUN_FINISHED after 5252 ms; 1 content frame(s); 4 char(s): "pong"
  PASS  journal replay  (1 ms)  7 frame(s) replayed; terminal RUN_FINISHED; 4 char(s) reconstructed

  ────────────────────────────────────────────────────────
  5 passed, 0 failed   (digest sha256:67ec86a9ee7ef705…)
  ────────────────────────────────────────────────────────
SMOKE: PASS
```

**5 / 5 PASS.** End-to-end digest: `sha256:67ec86a9ee7ef705…`.

---

## What each leg proves

| Leg                     | Asserts                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `control-plane healthz` | The plane is up and reports `{"status":"ok"}` over real HTTP                                                                                                 |
| `llm /models`           | The configured inference endpoint is reachable and serves the expected model                                                                                 |
| `POST /runs`            | Admission accepted the run (not queued) and returned a live run id with `running` status                                                                     |
| `SSE run stream`        | The AG-UI frame stream delivers the model's tokens and reaches the terminal `RUN_FINISHED`; content reconstructs to the exact `pong` (4 chars)               |
| `journal replay`        | The durable journal re-plays the same lane (7 frames) to the same terminal state and the same reconstructed text — proof the journal is the system of record |

The **journal replay** leg is the key one: it confirms the streamed run was not
merely served live but durably journaled, and that replay reconstructs byte-for-byte
the same content. This is the same path the GUI uses on reload and the same path
`docs/ops/operations.md` §3 documents for restart.

## Timing

`5252 ms` end-to-end on the SSE leg (first token through `RUN_FINISHED`) for a
single-word response on the 27B model. The runner records timing for observability
but **enforces no speed threshold** — the assertion is correctness (terminal state +
reconstructed content), not latency.

---

## How to run

```sh
# Requires the control plane running on :8420 and the LLM on :8090:
pnpm smoke:live

# Override the plane if it is not on the default port:
CASES_BASE_URL=http://127.0.0.1:8420 pnpm smoke:live
```

The runner prints the summary above and exits non-zero on any leg failure, so it
is suitable as a post-deploy canary.
