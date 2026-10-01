# Slice 1 Definition of Done — Audit Matrix (task 9.1)

Status per DoD item: **PASS** (evidence cited) · **PARTIAL** (evidence cited + gap
named) · **GAP** (no referent yet). Audited 2026-09-30 against the working tree
at the commit just before this file; evidence is file:line or test-name.

## Functional (9)

| #   | Item                                      | Status | Evidence                                                                                                                                                                           |
| --- | ----------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Browser sends a prompt through CASES      | PASS   | Web composer → `api.createRun` (apps/web/src/lib/api.ts) → `POST /api/v1/runs`; live smoke 8.5/8.8.                                                                                |
| 2   | CASES streams real output from port 8090  | PASS   | `LlamaCppInferenceAdapter` (llamacpp-inference.ts) → 127.0.0.1:8090; live smokes produce real model text.                                                                          |
| 3   | Browser never contacts port 8090 directly | PASS   | Web app talks only to :8420 (Vite proxy `/api` → control plane); no 8090 reference in `apps/web/src`.                                                                              |
| 4   | Cancellation aborts upstream inference    | PASS   | `cancel mid-run → 202 … cancelled` (sse-cancel.test.ts); "cancellation wins over adapter error" (run-orchestrator.test.ts); live smoke 8.8 cancel PASS.                            |
| 5   | Refresh reconstructs completed runs       | PASS   | "replays a completed run: full AG-UI frame sequence, no duplicates" (sse-cancel.test.ts); reducer determinism tests (use-run-stream.test.ts); live reload replay PASS (smoke 8.8). |
| 6   | Active runs obey disconnect policy        | PASS   | "SSE client disconnect while run is active → run cancelled" (sse-cancel.test.ts); mandate in run domain (run.ts:59).                                                               |
| 7   | Two concurrent runs supported             | PASS   | "runs two concurrent runs through the real lease table + adapter, promoting a queued third" (run-orchestrator.test.ts).                                                            |
| 8   | Additional runs queue predictably         | PASS   | "queues at capacity, rejects with QueueFullError when full, and promotes on release" (run-orchestrator.test.ts).                                                                   |
| 9   | Model timing and usage visible            | PASS   | `cases.inference.telemetry` CUSTOM frame (agui-frames.test.ts); EvidencePane renders TTFT/TPS/tokens.                                                                              |

## Governance (6)

| #   | Item                                              | Status | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | ------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Every run records constitution version and digest | PASS   | `Run` aggregate carries both (run.ts:73-75); journaled on `run.requested` (run.ts:230-231) → durable in `events`. Surfaced on the read model: `RunRecord` + both producers (live `toRecord()`, restore `rebuildProjections()`, null for pre-field lanes); `GET /runs` + `GET /runs/:id` return them. ADR-0030. Evidence: run-projection.test.ts (12, incl. legacy→null), projection-rebuild-sqlite.test.ts (2), run-endpoints.test.ts (8, live-HTTP digest proof). |
| 2   | Every run receives an S3 admission decision       | PASS   | `PolicyPort.evaluate` at admission; "denies when policy fails and journals run.rejected" (run-orchestrator.test.ts); 403 test (run-endpoints.test.ts).                                                                                                                                                                                                                                                                                                             |
| 3   | Every active run has an S2 lease                  | PASS   | run-lease-table.test.ts (cap 2, idempotent acquire/release); orchestrator holds lease through the run.                                                                                                                                                                                                                                                                                                                                                             |
| 4   | Every terminal run receives an S3* audit          | PASS   | `RunOrchestrator` hooks `auditTerminal` after each terminal transition (completed/cancelled/failed, run-orchestrator.ts: `auditTerminalRun`); `AuditCompletionService` journaled `cases.audit.finding-raised.v1` + `cases.audit.completed.v1` on the run's own lane; 15 checks in `RunAuditor` (audit-service.ts); wired end-to-end in composition.ts. Integration: audit-terminal.test.ts (4 cases) + unit: audit-completion.test.ts (5).                         |
| 5   | Critical audit failure raises an algedonic event  | PASS   | `JournalAlgedonicRaiser` (concrete `AlgedonicPort`) journals `cases.algedonic.signal-raised.v1` and degrades readiness for critical signals; finding→trigger mapping in algedonic-signal.ts (justified in ADR-0014); wired in composition.ts. Proven live: corrupted store → `hash-chain-break` (critical) → `event_sequence_corruption` signal + inference readiness degraded (audit-terminal.test.ts).                                                           |
| 6   | Forbidden capabilities remain unavailable         | PASS   | Policy evaluates the command against the ports manifest (ADR-0009); no shell/fs capability exists to deny — see Security #7.                                                                                                                                                                                                                                                                                                                                       |

## Architecture (5)

| #   | Item                                         | Status | Evidence                                                                                                                                                                                             |
| --- | -------------------------------------------- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Domain/application have no framework imports | PASS   | depcruise rules (0 violations, 49 modules); `pnpm test:architecture`.                                                                                                                                |
| 2   | Adapters replaceable through ports           | PASS   | Hexagonal ports per slice (ADR-0003/0004); DI at composition root; tests substitute fakes throughout.                                                                                                |
| 3   | Slice internals do not leak                  | PASS   | depcruise slice-boundary rules; only `slices/*/index.ts` re-exports.                                                                                                                                 |
| 4   | All external data validated                  | PASS   | Strict JSON-Schema 2020-12 request validation (run-wire.test.ts, 9 cases incl. unknown-property rejection); config schema validation (cases-config.schema.json); LLM frames type-checked before use. |
| 5   | Architecture tests pass                      | PASS   | `pnpm test:architecture` green in the 105/105 run.                                                                                                                                                   |

## Reliability (7)

| #   | Item                                                     | Status  | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Event sequences contiguous                               | PASS    | "persists a full lifecycle with a contiguous hash chain" + "rejects an out-of-order sequence with SequenceMismatchError" (sqlite-journal.test.ts).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 2   | Append and projection update atomic                      | PASS    | Transactional append (sqlite.ts:5 "first append for a run creates the run row … transactional"); "projects run lifecycle columns from run events" (sqlite-journal.test.ts).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3   | Cancellation idempotent                                  | PASS    | "cancellation is idempotent (repeat returns no event)" (run-aggregate.test.ts); "cancel of a terminal run → 409" (sse-cancel.test.ts).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 4   | Shutdown handles active requests                         | PARTIAL | `drainRuns` exercised in all three integration suites; start.ts SIGINT/SIGTERM drain with 15 s bound. No process-level kill test.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| 5   | Malformed upstream data → controlled failure             | PASS    | HTTP 500 → `stream-error` (llamacpp-inference.test.ts). Non-JSON `data:` lines skipped without crashing + empty `data:` lines handled gracefully — explicit tests (llamacpp-inference.ts:275-279 skip path, bounded by idle timer); `llamacpp-inference.test.ts` 12/12 (was 10). Committed `e90637b`.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 6   | No orphan run remains indefinitely active                | PASS    | Recovery sweep on journal open: `recoverOrphanedRuns` (orphan-recovery.ts) appends a terminal `cases.run.failed.v1` (`errorCode: "orphan-recovered"`) to every lane with no terminal event, via `appendExpected` (optimistic concurrency), idempotent. ADR-0016. Evidence: orphan-recovery.test.ts (6 unit), orphan-recovery-sqlite.test.ts (real SQLite restart: verifyChain + auditor recomputation validate the extended lane).                                                                                                                                                                                                                                                                                                         |
| 7   | Backup, recovery, projection rebuild documented & tested | PASS    | All three primitives present and tested (ADR-0017). **Backup:** `SqliteEventJournal.backup()` via `VACUUM INTO` → standalone self-consistent copy (backup.test.ts, real SQLite). **Recovery:** `scripts/db-recover.ts` — read-only `--check` sweep via `SqliteEventJournal.verifyAllChains()` (same ADR-0015 convention as the auditor), `--restore` from a good backup; 4 unit tests (clean/tampered/garbage/empty). **Projection rebuild:** `rebuildProjections()` + orchestrator `restoreProjections()` seam rebuild the read model from the journal at boot (mandate from `requested`, status replayed, rejected lanes skipped, `threadId: null` documented limit) — 11 unit + 2 integration tests (real SQLite close→reopen→rebuild). |

## Security (8)

| #   | Item                                             | Status | Evidence                                                                                                                                        |
| --- | ------------------------------------------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Services bind to loopback                        | PASS   | Config schema pins `host` to `^(127\.0\.0\.1                                                                                                    | localhost)$` (cases-config.schema.json:23) — env override included; LLM adapter rejects non-loopback base URLs (llamacpp-inference.test.ts). |
| 2   | Ports 8080/8090 not reused                       | PASS   | var/config/ports.json `reserved`; CASES on 8420/8421/8422/8423/8431/8432.                                                                       |
| 3   | Raw private reasoning not persisted              | PASS   | ADR-0006 strip test asserts no `reasoning_content` in serialized frames/results (llamacpp-inference.test.ts).                                   |
| 4   | Model output rendered safely                     | PASS   | React text nodes (auto-escaped); no `dangerouslySetInnerHTML` in `apps/web/src`.                                                                |
| 5   | Request limits and timeouts exist                | PASS   | Rate limit 429 test (http-shell.test.ts); bodyLimit 512 KiB (app.ts:94); connect/idle/run timeouts; prompt 128 KiB cap (run-aggregate.test.ts). |
| 6   | Security headers present                         | PASS   | "strict CSP, nosniff, restrictive Permissions-Policy" (http-shell.test.ts).                                                                     |
| 7   | No shell or filesystem tool in Slice 1           | PASS   | No `child_process`/`node:fs`/`exec(` in `apps/control-plane/src/slices/run`.                                                                    |
| 8   | Dependency audit: no unreviewed critical finding | GAP    | `pnpm audit:deps` script exists; audit not yet run, report not produced.                                                                        |

## User experience (10)

| #   | Item                                                  | Status | Evidence                                                                                                 |
| --- | ----------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------- |
| 1   | Desktop and mobile layouts pass                       | PASS   | 3-pane grid; mobile one-column breakpoint (app.css).                                                     |
| 2   | Keyboard-only operation passes                        | PASS   | Native button/input elements; global `:focus-visible` (base.css:93).                                     |
| 3   | Reduced-motion behavior passes                        | PASS   | `@media (prefers-reduced-motion: reduce)` (base.css:99); boot pulse honors it.                           |
| 4   | Focus is visible                                      | PASS   | Global focus-visible ring + per-control rules (app.css:195/437).                                         |
| 5   | Empty/loading/error/cancelling/replay states designed | PASS   | 21/21 spec required-state inventory (task 8.7).                                                          |
| 6   | Light and dark pass WCAG AA                           | PASS   | Full token contrast computation; `--fg-faint` (both themes) and dark `--err` fixed to ≥4.5:1 (task 8.7). |
| 7   | Primary action obvious                                | PASS   | Composer bottom-anchored, auto-focused; "+ New run" in runs pane.                                        |
| 8   | No raw exception reaches the browser                  | PASS   | RFC 9457 problem titles surfaced (conversation pane); no stack traces rendered.                          |

## Engineering quality (7)

| #   | Item                                                      | Status | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| --- | --------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `pnpm check` passes                                       | PASS   | G7 (`e91262b`) reformatted all 53 drifted files (the register's "12" was stale); the `build` leg's pre-existing defect is fixed by the source-monolith model (G9, ADR-0029). Live: full gate exit 0 — format:check, lint, typecheck, 204 tests, depcruise 0, build.                                                                                                                                                                                                                                                            |
| 2   | Clean checkout builds reproducibly                        | PASS   | **Fresh-checkout proven (2026-10-01):** pristine `git clone` → `pnpm install` (committed lockfile, 1.3 s) → full `pnpm check` gate **exit 0** (format:check, lint, typecheck, unit 13 files/125, contract 1/8, integration 18 files/77, depcruise 0, build both apps). ADR-0029: root `build` builds the two apps only (the 6 `@cases/*` packages are source-consumed, no build by design); `start` runs `node --import tsx …/start.ts`. The other G9 sub-items are resolved (Governance 1 ADR-0030, Reliability 5 `e90637b`). |
| 3   | Lockfile committed                                        | PASS   | pnpm-lock.yaml tracked in git.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 4   | OpenAPI validates                                         | PASS   | Contract test with `@readme/openapi-parser` (openapi.test.ts, 7 cases).                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 5   | Schemas and generated files current                       | PASS   | `scripts/generate-contracts.ts` (G5, ADR-0027) writes `packages/contracts/generated/` (openapi.json + six JSON Schemas) with a path-sorted `manifest.json` `{path, sha256}`; `pnpm contracts:generate --check` enforces currency (live: "current (7 files)").                                                                                                                                                                                                                                                                  |
| 6   | Live model smoke test passes                              | PASS   | `evals/runners/live-smoke.ts` (G5, ADR-0027) — `pnpm smoke:live` runs healthz → llm `/models` → live `POST /runs` + SSE → journal replay; records timing, no speed threshold. Live: 5/5 PASS, real "pong" from qwen3.8-27b-code, 7-frame replay; prints the summary report.                                                                                                                                                                                                                                                    |
| 7   | Docs: setup, operation, backup, recovery, troubleshooting | PASS   | `docs/ops/operations.md` — **Setup** (install/verify/dev, default ports, ADR-0029 source-run model), **Backup** (`VACUUM INTO`), **Integrity check/recovery** (`db:recover --check`), **Restart + projection rebuild**, quick-reference + troubleshooting tables. Companion: ADR-0017. The 8 G8 deliverable reports are in `docs/reports/` (coverage, architecture-conformance, accessibility, dependency-audit-and-sbom, live-smoke-report, known-limitations, slice-2-recommendations).                                      |     |

## Gap register (input to task 9.2)

Ordered by DoD exposure (spec-mandated items first, then cheap wins):

- **G1 — S3\* terminal audit + algedonic wiring** (Governance 4, 5). **RESOLVED (2026-10-01).** Orchestrator hooks `auditTerminal` on every terminal path (G1c-4, `801dc27`); `AuditCompletionService` journals findings + `cases.audit.completed.v1` on the run's own lane (G1c-3); `JournalAlgedonicRaiser` raises the algedonic signal + degrades readiness for critical findings (G1c-2); finding→trigger mapping + `RunAuditor` 15 checks (G1c-1/G1b). ADR-0014 justifies the mapping. Evidence: audit-terminal.test.ts (4), audit-completion.test.ts (5), run-auditor.test.ts; integration 38, depcruise 0.
- **G2 — Orphan-run recovery** (Reliability 6). **RESOLVED (2026-10-01).** `EventJournalPort.listRuns()` (both adapters) + `recoverOrphanedRuns` sweep on journal open: lanes with no terminal event are closed with a terminal `cases.run.failed.v1` (`errorCode: "orphan-recovered"`, `recovered: true`), reusing the lane's own `policyVersion` and `appendExpected` for optimistic concurrency; idempotent on re-sweep. ADR-0016. Evidence: orphan-recovery.test.ts (6 unit), orphan-recovery-sqlite.test.ts (real SQLite restart: close→reopen→recover, `verifyChain` + auditor `computeEventHash` recomputation validate the extended lane).
- **G3 — Backup / recovery / projection rebuild** (Reliability 7). **RESOLVED (2026-10-01).**
  (a) `SqliteEventJournal.backup(target)` via `VACUUM INTO` → standalone
  self-consistent copy (backup.test.ts, real SQLite); (b) `scripts/db-recover.ts`
  read-only `--check` sweep via `SqliteEventJournal.verifyAllChains()` (same
  ADR-0015 convention as the auditor) + `--restore` from a good backup — 4 unit
  tests (clean/tampered/garbage/empty); (c) `rebuildProjections()` + orchestrator
  `restoreProjections()` seam rebuild the read model at boot (mandate from
  `requested`, status replayed, rejected lanes skipped, `threadId: null`
  documented limit) — 11 unit + 2 integration tests (real SQLite
  close→reopen→rebuild). Ops doc: `docs/ops/operations.md`. ADR-0017. DoD
  Reliability 7 → PASS.
- **G4 — OTel telemetry adapter: RESOLVED** (spec mandates OpenTelemetry; was:
  deps present, `packages/observability` port present, but the concrete SDK
  wiring the port's doc comment promises did not exist). All lanes
  (G4a+G4b adapter, G4c1 port, G4c2 run, G4c3a inference, G4c3b journal, G4c3c
  HTTP, G4c3d SSE, G4c3e audit, G4c3f `/metrics`) are live-proven.
  - **G4a+G4b RESOLVED** (`otel-observability.ts` + composition/start wiring,
    ADR-0018): the concrete `NodeSDK` adapter (OTLP-HTTP trace + metric
    exporters, explicit service resource, semconv service.name/version) behind
    the port; `start()` before the listener, `shutdown()` (flush-swallowing)
    folded into root `close()`; spec-shaped structured logs through the port
    with active-span traceId/spanId enrichment. Live-proven (real process +
    real OTLP sink decoding the wire span); full gate green.
  - **G4c1 RESOLVED** (`packages/observability/src/telemetry.ts` + adapter
    `telemetry()` + live wire test): the port's promised span + metric surface,
    defined OTel-agnostic (`TelemetryTracer.runInSpan` / `TelemetryMeter`).
    `runInSpan` runs on `api.context.with` + explicit `span.end()` in `finally`
    (verified: correct async durations, rejection propagates, span ended exactly
    once). Meter backed by the OTel global meter (counter/histogram/upDownCounter/
    gauge). Disabled mode is inert no-ops that never throw. `shutdown()` now calls
    `api.trace.disable()`/`api.metrics.disable()` — `NodeSDK.shutdown()` leaves a
    disposed global provider that silently drops all later telemetry (probe: 2nd
    SDK start exported nothing until the global was cleared). Live-proven: parent
    - nested async spans and counter+gauge+histogram round-trip to a real OTLP
      sink, decoded (nested `parentSpanId` == parent `spanId`, shared `traceId`).
      3 integration cases; full gate green. ADR-0019.
  - **G4c2 RESOLVED** (run-orchestrator instrumentation, ADR-0020): the
    orchestrator's four spec spans — `cases.policy.evaluate`,
    `cases.coordination.acquire`, `cases.admission.evaluate`,
    `cases.run.execute` — and the run-lane metrics
    (`cases_runs_{requested,admitted,rejected,completed,failed,cancelled}_total`
    counters, `cases_runs_active`/`cases_runs_queued` gauges,
    `cases_run_duration_seconds` histogram). The run slice consumes a
    **slice-local structural port** (`slices/run/ports/telemetry.ts`, the
    `TerminalAuditPort` pattern) — depcruise `core-no-framework` forbids it
    importing `@cases/observability` directly; the composition root passes
    `observability.telemetry()`, which satisfies it structurally (NOOP when
    unwired, so all 6 existing orchestrator tests keep running against the
    no-op path). Gauges are **derived from live run status** (drift-free, no
    maintained set); duration comes from the `ClockPort` (never a raw clock
    read), so it is deterministic under `FixedClock`. Live-proven: a real
    `OtelObservability` + real `RunOrchestrator` drive a completed run and a
    failed run to a real OTLP sink; the decoded wire carries all four span
    names + status/model/policy attributes and all seven run-lane metric
    names. 3 integration cases; full gate green (186 tests / 26 files).
  - **G4c3a RESOLVED** (inference-lane instrumentation, ADR-0021): the
    `LlamaCppInferenceAdapter` now emits `cases.inference.{discover,connect,stream}`
    (discover top-level, connect nested in the connect phase, stream wrapping the
    whole awaited stream via the async-safe `runInSpan`) + the inference metrics
    (`cases_inference_time_to_first_token_seconds` / `cases_inference_tokens_per_second`
    histograms, `cases_inference_input_tokens_total` / `cases_inference_output_tokens_total`
    counters, `cases_inference_stream_errors_total` counter). Reuses the run
    slice's local `RunTelemetry` port (the adapter is in the same slice) with a
    NOOP default, so the 10 existing single-arg unit tests run unchanged. TTFT/TPS
    use `performance.now()` (real network timing, not the ClockPort — that
    invariant governs run-level domain bookkeeping). **Key fix:** the adapter is
    constructed AFTER `observability.start()` in the composition root — instruments
    are created at construction and `OtelMeter` captures the global meter at that
    moment, so building before `start()` bound them to a no-op proxy (the spec's
    "OTel initializes before instrumented modules" ordering made concrete).
    Live-proven: real `OtelObservability` + real loopback llama.cpp SSE server +
    real adapter drive a successful stream (real `gen_ai.usage.output_tokens=7` /
    `input_tokens=5` on the wire) and a failed one (`status.code==ERROR` + the
    stream-errors counter). 2 integration cases; full gate green (188 tests /
    27 files).
  - **G4c3b RESOLVED** (journal-lane instrumentation, ADR-0022): a
    `TelemetryEventJournal` decorator in `foundation/adapters/` wraps the
    `EventJournalPort` so EVERY append (orchestrator, audit, algedonic,
    recovery) emits the `cases.journal.append` span + the
    `cases_journal_append_duration_seconds` histogram +
    `cases_journal_append_failures_total` counter in one place — no
    per-call-site instrumentation, and no framework dep added to the shared
    dependency-free `@cases/event-journal` package. `cases.event.sequence` is
    read from the stored event (journal-assigned); a throwing append sets the
    span `status.code==ERROR` + increments the failures counter, then
    re-throws. The composition root keeps the raw journal for the readiness
    probe (a read outside any run trace) and constructs the decorator AFTER
    `observability.start()` (the ADR-0021 instrument-creation ordering).
    Live-proven: real `OtelObservability` + real `InMemoryJournal` inner + real
    decorator + real OTLP sink drive a successful `append`/`appendExpected`
    (span + duration metric, real `cases.event.sequence=1/2`) and a
    stale-`appendExpected` failure (ERROR span + failures counter). 2
    integration cases; full gate green (190 tests / 28 files).
  - **G4c3c RESOLVED** (HTTP-lane instrumentation, ADR-0023): a single
    `onRequest` hook in `buildApp` (gated on `options.telemetry !== undefined`)
    opens a `cases.http.request` span per request with `http.method`, the
    low-cardinality `http.route` template (`request.routeOptions.url`, omitted
    for unmatched routes), and `cases.run.id` (from `request.params`), and
    closes it off `reply.raw.on("close")` (setting `http.response.status_code`)
    — the raw-socket close point is the one that also covers SSE `hijack()`
    replies, which bypass `onResponse`, so no span leaks on stream routes.
    The hook is registered before rate-limit so `429`s are spanned, and a
    new `TelemetryTracer.startSpan` returns the open span handle (open across
    two lifecycle points, not an ambient `context.with`). **Key fix:** the
    hook MUST be `async` — a _synchronous_ `onRequest`/`onSend` hook hangs
    every real-socket request in this project (reproduced outside vitest and
    outside the OTel SDK with a trivial `() => {}` hook: no-hook 200/~18ms,
    sync `onRequest` hang, async `onRequest` 200/~2ms, sync `onSend` hang,
    sync `onResponse` fine). The existing `onSend` hook is already `async`,
    which is why baseline tests never exposed it. Live-proven: real
    `OtelObservability` + real `NodeSDK` + real OTLP collector + `buildApp`
    with `telemetry` wired + real `listen` + real `fetch` drive a `202` POST,
    a `200` GET (with `cases.run.id`), an unknown-route `404` (no
    `http.route`), and a handler `404` (with `http.route`); the decoded wire
    carries `cases.http.request` with the right attributes, one closed span
    per request. 5 integration cases; full gate green (195 tests / 29 files).
  - **G4c3d RESOLVED** (SSE-lane instrumentation, ADR-0024): a small
    composition-layer helper (`bootstrap/sse-telemetry.ts`, `createSseTelemetry`)
    opens a `cases.stream.publish` span when the replay/tail route's stream
    connection opens and closes it in the route's single idempotent
    `closeStream()` funnel — the one exit for both normal completion and client
    disconnect, and the point the route holds because `reply.hijack()` bypasses
    Fastify's `onResponse` (the ADR-0023 "close off the raw socket" reasoning).
    `cases_sse_connections_active` is an up-down counter used as a portable
    gauge (`+1` open / `−1` close; OTel 0.222's sync API has no plain gauge),
    and `cases_sse_reconnections_total` fires when a client resumes with a
    `Last-Event-ID` (`afterSequence > 0` — the signal the route already parses).
    The span records `cases.run.id`, `cases.stream.status` (`completed` vs
    `disconnected`) and `cases.stream.frames_sent`. Instruments are built in
    the composition root after `observability.start()` (ADR-0021 ordering);
    `createSseTelemetry(undefined)` is an inert NOOP for shell/unit paths.
    **Lesson:** OTLP proto3 JSON encodes `asDouble` as a bare JSON number (not
    a `{value}` wrapper) — a test-side metric reader that assumed the wrapper
    decoded every dataPoint as `NaN`; the production telemetry was correct.
    Live-proven: real `OtelObservability` + `NodeSDK` + OTLP collector +
    `buildApp` with both the HTTP and SSE telemetry wired exactly as `start.ts`
    does, driving real SSE connections over the loopback socket — a completed
    replay (span `status=completed` + `frames_sent`), a `Last-Event-ID` resume
    (reconnect counter on the wire), a mid-run live stream
    (`cases_sse_connections_active` observed at `1`), and exactly one closed
    span per connection (no leaks). 4 integration cases; full gate green
    (199 tests / 30 files).
  - **G4c3e RESOLVED** (audit-lane instrumentation, ADR-0025): a
    composition-layer decorator (`bootstrap/audit-telemetry.ts`,
    `createTelemetryAuditor`) wraps the S3* `RunAuditor.inspectRun` at the
    composition seam — the auditor is a pure application-layer service that
    must not import the observability port (`core-no-framework`), so the span
    - counter are applied one layer up, where the canonical `Telemetry` port is
      in scope. Wrapping the auditor the composition root injects means every
      audit pass — the orchestrator's terminal-audit hook included — gets the
      span in one place. The `cases.audit.inspect` span records `cases.run.id`,
      the spec's `cases.audit.outcome` (passed | degraded | failed) and the
      finding count; `cases_audit_findings_total` fires once per finding, broken
      down on the allow-listed `finding_code` + `finding_severity` plus the run
      id (run-scoping, matching G4c3b). The counter is built at construction, so
      the composition root builds the decorator **after** `observability.start()`
      (ADR-0021 ordering); `createTelemetryAuditor(inner, undefined)` returns the
      inner auditor unchanged (no NOOP surface to maintain). Live-proven: real
      `OtelObservability` + `NodeSDK` + OTLP collector + `buildApp`, with the
      audit stack wired EXACTLY as `composition.ts` does (real `RunAuditor` +
      decorator + `AuditCompletionService` + real `JournalAlgedonicRaiser` + real
      `ReadinessRegistry`), driving real runs over the loopback socket — a clean
      run audits to `outcome = passed` / `findings = 0` with NO counter data
      point; a run whose admitted output budget is below the tokens the LLM emits
      raises a REAL `usage-over-budget` (error) finding → `outcome = degraded` /
      `findings = 1` AND the counter fires once on the wire (broken down on
      `finding_code` + `finding_severity` + run id); exactly one
      `cases.audit.inspect` span per audited run (no leaks). 4 integration cases;
      full gate green (203 tests / 31 files).
  - **`/metrics` RESOLVED** (Prometheus pull endpoint, ADR-0026, G4c3f): the
    canonical `@opentelemetry/exporter-prometheus@0.222.0` `PrometheusExporter`
    is a `MetricReader`, so it is registered as a **second** metric reader
    (`preventServerStart: true` — no side server, no `:9464` port) alongside the
    existing OTLP `PeriodicExportingMetricReader`; both readers observe the same
    instruments from the same meter provider, so pull and push report identical
    values. A node-free structural `HttpServerResponse` type + `metricsHandler()`
    seam is added to `ObservabilityPort` (the `node:http` cast stays confined to
    the adapter, keeping `packages/observability` node-type-free). `start.ts`
    reads `root.observability.metricsHandler()` and, when present, wires a
    `GET /metrics` route in `buildApp` that `reply.hijack()`s (ADR-0024 pattern)
    and hands `request.raw` + `reply.raw` to the handler (which writes `200`
    `text/plain` + the exposition); when absent it answers a present-but-empty
    `200` (minimal-change: no `start()` gating change — the spec's default
    `OTEL_ENABLED=false` yields an empty `/metrics`). The OpenAPI doc gains a
    `metrics` tag + `/metrics` path; the contract test's exact path set gains
    `/metrics`. Live-proven: real `OtelObservability` + `NodeSDK` (dual reader) +
    OTLP collector + `buildApp`, run routes wired EXACTLY as `composition.ts`
    does (real `RunOrchestrator` + real LLM adapter over the loopback socket) —
    `GET /metrics` returns `200` `content-type: text/plain`, and after a
    `POST /runs` the real `cases_runs_requested_total` counter (labelled on
    `cases.run.status` + `cases.run.result`) appears in the scraped body with
    value `1.0` while the OTLP push lane still carries it (both readers live);
    the off path (`buildApp` alone) is present / `200` / empty body. 3 cases;
    full gate green (206 tests / 32 files).
- **G5 — Missing scripts** (Engineering). **RESOLVED (2026-10-01, ADR-0027).** All
  four `package.json`-referenced scripts now exist and are live-proven:
  `scripts/dev-server.ts` (`pnpm dev` — spawns control plane :8420 + Vite :8421,
  prefixed `[api]`/`[web]` streaming, SIGTERM/SIGKILL teardown, crash propagation;
  live: spawn→stream→EADDRINUSE crash-detect→clean teardown→exit 1),
  `scripts/migrate.ts` (`pnpm migrate` — `schema_migrations` bookkeeping table +
  SHA-256 DDL checksum on top of the journal's idempotent `CORE_SCHEMA`; pure-read
  `--check` for CI/`/readyz`; hard drift failure; live: apply → idempotent re-check →
  empty-dir "not migrated"/exit 1/no-create → tampered-checksum "drifted"/exit 1),
  `scripts/generate-contracts.ts` (`pnpm contracts:generate` — serializes
  `CASES_OPENAPI` to `generated/openapi.json`, snapshots the six JSON Schemas, writes
  a path-sorted `manifest.json` of `{path, sha256}`; `--check` enforces "generated
  files are current"; live: 8 files written, `--check` "current (7 files)"),
  `evals/runners/live-smoke.ts` (`pnpm smoke:live` — new `evals/` tree; healthz →
  llm `/models` → live `POST /runs` + SSE to a terminal frame → journal replay;
  records timing, no speed threshold; live: 5/5 PASS, real "pong" from
  qwen3.8-27b-code, 7-frame replay). `CORE_SCHEMA` exported from
  `@cases/event-journal`; `evals/runners` added to `tsconfig.scripts.json` (root
  typecheck) and the eslint no-console entrypoint block. Gate: 206 tests / 32 files,
  depcruise 0, eslint 0, tsc clean.
- **G6 — E2E** (Engineering). **RESOLVED (2026-10-01, ADR-0028).**
  `pnpm test:e2e` crashed because Playwright had **no config** — it fell back to a
  repo-wide default test glob and swallowed the Vitest files (`openapi.test.ts`
  imports `describe` from `vitest`, undefined under the Playwright runner). Added
  `playwright.config.ts` at the repo root (spec L407; `testDir: ./e2e` is the crash
  fix) + `e2e/cases.spec.ts` — the Slice 1 core browser workflow: (1) system page
  (wordmark, control-plane-reachable through the Vite proxy, default dark theme,
  composer focused), (2) theme toggle + reload persistence (read back from
  `localStorage`), (3) runs list + selection → replay of an existing durable run,
  (4) **live prompt → stream → render → reload → replay** (the spec L885 canonical
  E2E): real Chromium drives :8421 → Vite proxy → control plane → journal → LLM
  :8090, then reloads and asserts byte-identical assistant text. `webServer`
  reuses the running stack locally / self-starts via `pnpm dev` on cold CI;
  `workers: 1` (shared journal); generous timeouts, no speed threshold. It is a
  **live gate** (`check:all`, not core `check`) because test 4 needs the LLM.
  `tsconfig.e2e.json` (browser DOM lib) added; root `pnpm typecheck` now covers it.
  Live: 4/4 passed (6.5 s; the live-prompt test 5.0 s, real "pong" from
  qwen3.8-27b-code). Gate: 206 tests / 32 files, depcruise 0, eslint 0, tsc clean,
  E2E 4/4, prettier clean.
- **G7 — Prettier drift** (Engineering 1). **RESOLVED (2026-10-01, `e91262b`).**
  `pnpm format:check` actually flagged **56** tracked files (the register's "12"
  was stale), not 12: 31 `.ts` (control-plane source + tests from G1–G4), 20
  `.md` (14 ADRs + decisions README + ops doc + the canonical spec), 4 `.json`
  (contracts schemas + generated openapi/event-payloads). `pnpm format`
  (prettier --write .) reformatted all 53 tracked files (the 2 untracked
  skills-system `.md` files and the pre-existing `.odt` change are not this work
  and were left out). Purely cosmetic — line-wrapping reflow, no logic changes.
  This cleared the `format:check` leg. Its companion leg, `build` (the final step
  of `pnpm check`), was blocked by a **pre-existing** root-script defect
  (independent of formatting) — that is G9's clean-checkout build, resolved by
  ADR-0029. After both, `pnpm check` runs **end-to-end, exit 0** (format:check,
  lint, typecheck, 204 tests, depcruise 0, build).
- **G8 — Reports & docs** (Engineering 6, 7 + deliverables). **CLOSED
  (2026-10-01).** All 8 deliverables produced with live evidence (no invented
  numbers): coverage report, architecture-conformance report, accessibility
  report, dependency audit + SBOM, live smoke report, ops doc
  (setup/backup/restore/troubleshooting), known limitations, Slice 2
  recommendations.
  - **Coverage report** (`docs/reports/coverage-report.md`): `pnpm coverage` →
    **74.06% stmts / 64.52% branches / 77.05% funcs / 75.29% lines**; per-area
    rollup (control-plane 84.2%, event-journal 76.8%, web 38.0%, configuration
    0%) + weakest-file list + grounded gap explanation. Raw: `coverage/`.
  - **Architecture conformance** (`docs/reports/architecture-conformance.md`):
    `depcruise` **0 violations (69 modules, 92 deps)**; `core-no-framework` +
    layer-direction + slice-isolation rules enforced as a build leg (`pnpm check`).
  - **Accessibility report** (`docs/reports/accessibility-report.md`): static
    source audit of the full web surface — verified strengths (`lang`,
    landmarks, `role="alert"`, `aria-current`, `sr-only` label, text-not-color
    state) + honest low-severity residuals (no `role="log"` on the stream, no
    `aria-pressed` on theme toggle, no automated a11y gate).
  - **Dependency audit + SBOM** (`docs/reports/dependency-audit-and-sbom.md` +
    `docs/reports/sbom.cyclonedx.json`): `pnpm audit --prod` → **No known
    vulnerabilities**; committed CycloneDX 1.7 SBOM (405 components,
    `pkg:npm/cases@0.1.0`) from the committed lockfile via cdxgen.
  - **Live smoke report** (`docs/reports/live-smoke-report.md`): 5/5 PASS, real
    "pong" from qwen3.8-27b-code, 7-frame journal replay, digest
    `sha256:67ec86a9ee7ef705…`.
  - **Ops doc** (`docs/ops/operations.md`): added the missing **Setup** section
    (install/verify/dev, default ports, ADR-0029 source-run model) to the
    existing backup/integrity/recovery/restart + troubleshooting content. DoD
    Engineering 7 → PASS.
  - **Known limitations** (`docs/reports/known-limitations.md`): 10-item honest
    register (threadId not journaled; checksum-pinned `runs` table; rejected
    runs not projected; per-run S2/S3 not surfaced; no S3* findings on clean
    runs; coverage gaps; no a11y gate; audit/E2E in `check:all`; live-suite
    deps; single-writer journal) each with root cause + follow-up.
  - **Slice 2 recommendations** (`docs/reports/slice-2-recommendations.md`):
    ROI-ordered tiers (T1: audit+SBOM in gate, a11y gate, coverage floor;
    T2: durable threadId, per-run S2/S3, hermetic finding-fires test;
    T3: frontend test project, CI live-smoke/E2E, multi-instance) + explicit
    non-recommendations (no `runs`-table columns, no esbuild dist, no
    raising the finding threshold).
  - **G8 CLOSED (2026-10-01).** All 8 deliverables committed. **Gap register
    G1–G9 now fully resolved.**
- **G9 — PARTIALs to firm up** — **CLOSED (2026-10-01).** Three sub-items:
  constitution digest on the run (Governance 1, ADR-0030); malformed-SSE test
  (Reliability 5); clean-checkout build verification (Engineering 2, ADR-0029).
  All three resolved (see below).
  - **Reliability 5 (malformed-SSE test) RESOLVED (2026-10-01, `e90637b`).**
    Added two explicit tests to `llamacpp-inference.test.ts` (live-HTTP fake
    llama.cpp): non-JSON `data:` lines between valid blocks are skipped without
    crashing, and empty `data:` lines are handled gracefully. 12/12 (was 10).
  - **Governance 1 (constitution digest on the run) RESOLVED (2026-10-01,
    ADR-0030).** The digest was already captured on the `Run` aggregate and
    journaled on `run.requested` (durable in `events`); the gap was the read
    model. Surfaced `constitutionVersion`/`constitutionDigest` (nullable) on
    `RunRecord` + both producers (live `toRecord()`, restore
    `rebuildProjections()` with `null` for pre-field lanes); additive to the
    `run-response` schema + OpenAPI `Run` component + web mirror. Live:
    run-projection.test.ts (12, incl. legacy→null), projection-rebuild-sqlite.
    test.ts (2), run-endpoints.test.ts (8, real-HTTP digest proof). `pnpm check`
    exit 0.
  - **clean-checkout build (Engineering 2) RESOLVED (2026-10-01, ADR-0029).**
    The root `build` was demanding builds from the 6 source-consumed `@cases/*`
    packages (which have none, by design) and the compiled app `dist` didn't run
    under plain node (`ERR_MODULE_NOT_FOUND` on the packages' `.ts` source — the
    `.js`-suffixed import convention only tsx resolves). Aligned the scripts with
    the source-monolith model the whole repo already uses: root `build` now builds
    the two apps only; `start` runs `node --import tsx …/start.ts` (the same
    command `pnpm dev` uses). Live: `pnpm check` passes end-to-end (exit 0);
    `pnpm start` boots from source (journal open, orphan recovery, projection
    rebuild) and reaches the HTTP bind (EADDRINUSE on the held port, not the old
    module error). **Literal fresh-checkout proven (2026-10-01):** pristine
    `git clone` → `pnpm install` (committed lockfile, 1.3 s) → full `pnpm check`
    gate **exit 0** (unit 13 files/125, contract 1/8, integration 18 files/77,
    depcruise 0, build both apps) — 210 tests, no code change required.
  - **G9 CLOSED (2026-10-01).** All three sub-items resolved: Reliability 5
    (`e90637b`), Governance 1 (ADR-0030, `fc572e9`), clean-checkout build
    (ADR-0029, `53252d7` + fresh-checkout proof). DoD Engineering 2 → PASS.
