# ADR-0021: Inference-lane telemetry instrumentation (G4c3a)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §Observability obligates the 11 named spans + ~19 `cases_*` metrics at
real call-sites; live tests over mocks)

## Context

ADR-0020 (G4c2) established the pattern for instrumenting a slice that may not
import `@cases/observability`: a **slice-local structural telemetry port**,
injected at the composition root, `NOOP` by default. G4c3a applies that pattern
to the **inference lane** — `LlamaCppInferenceAdapter`, the S2 execution
lane's only model-egress point — the highest-value remaining call-sites because
it carries genuine LLM signals: time-to-first-token, tokens/second, input/output
token totals, and stream errors.

The inference lane's spec signals:

- **Spans:** `cases.inference.discover` (the `GET /v1/models` readiness probe),
  `cases.inference.connect` (the stream connect phase — request to response
  headers), and `cases.inference.stream` (the whole stream, request to the
  final SSE event).
- **Metrics:** `cases_inference_time_to_first_token_seconds` (histogram),
  `cases_inference_tokens_per_second` (histogram),
  `cases_inference_input_tokens_total` / `cases_inference_output_tokens_total`
  (counters), and `cases_inference_stream_errors_total` (counter).

A constraint not present in G4c2: the adapter's OTel **instruments are created
in its constructor**, and `OtelMeter` captures `api.metrics.getMeter()` at
instrument-creation time. In `composition.ts` the adapter was constructed
_before_ `await observability.start()` — so instruments built there bind to the
**no-op meter proxy** and never record. The spec mandates the ordering ("Open
Telemetry must initialize before importing instrumented application modules");
G4c2's orchestrator metrics reach the wire only because the orchestrator is
constructed _after_ `start()`.

## Decision

1. **Reuse the run slice's local port, not a new one.**
   `LlamaCppInferenceAdapter` lives in `slices/run/adapters/` — the same slice
   as `slices/run/ports/telemetry.ts` (the `RunTelemetry` port from ADR-0020).
   `adapters/` is _not_ framework-restricted by depcruise `core-no-framework`
   (that rule covers only `domain|application|ports`), so it _could_ import
   `@cases/observability` — but it does not. For consistency, a single shared
   port, and a shared `NOOP_TELEMETRY` fallback, the adapter takes
   `RunTelemetry` from `../ports/telemetry.js`. The composition root passes
   `observability.telemetry()`, satisfying it structurally — the same seam as
   the orchestrator.

2. **`telemetry` is an optional second constructor arg, `NOOP` by default.**
   `new LlamaCppInferenceAdapter(base, observability.telemetry())`. Every
   pre-existing single-arg construction (the 10 unit tests) runs unchanged
   against the inert path — zero test blast radius.

3. **Construct the adapter AFTER `observability.start()`** (the one change to
   `composition.ts`). The adapter's instruments are created at construction;
   moving the construction below `await observability.start()` binds them to
   the live global meter provider instead of a no-op proxy. This is the spec
   ordering made concrete.

4. **`cases.inference.stream` wraps the whole stream; `cases.inference.connect`
   nests inside the connect phase.** The whole-stream span is async-safe via
   the G4c1 `runInSpan` (`api.context.with` + `span.end()` in `finally` after
   `await fn(span)`), so it spans the full awaited stream and a throwing stream
   re-throws after the span is ended. `cases.inference.connect` wraps only the
   `fetch`-to-headers phase. `cases.inference.discover` wraps the `ping()`
   probe as a top-level span (no parent).

5. **Timing uses `performance.now()`, not the `ClockPort`.** TTFT and TPS are
   real-time measurements on a network component that already drives
   `setTimeout` / `AbortSignal.timeout`; OTel histograms want high-resolution
   wall time. The `ClockPort` invariant governs _run-level domain bookkeeping_
   (the G4c2 `cases_run_duration_seconds`), not adapter-internal timing.

6. **The `gen_ai` usage attributes are set on the stream span, and `prompt_tokens`
   is surfaced adapter-internally.** llama.cpp's final SSE chunk carries
   `usage.completion_tokens` + `usage.prompt_tokens`. The adapter already read
   `completion_tokens` (→ the `usage` frame + output-tokens counter); it now
   also captures `prompt_tokens` (→ input-tokens counter). `prompt_tokens` is
   delivered through a private `handleSSEBlock` callback, **not** added to the
   public `InferenceFrame` — the port contract is unchanged (this is an
   adapter-internal telemetry concern). The real measured values land on the
   span as `gen_ai.usage.output_tokens` / `gen_ai.usage.input_tokens`.

7. **Error path increments `cases_inference_stream_errors_total` + marks the
   span `ERROR`.** `failStream` (a `never`-returning helper) records the error
   on the span (→ `SpanStatusCode.ERROR`) and increments the counter labelled
   by `cases.model.id` + `cases.inference.error` (the error code). Caller-initiated
   cancellation is **not** a stream error — it re-throws the abort without
   incrementing (spec §Cancellation).

## Consequences

**Positive**

- The inference lane emits its three spec spans + five metrics on the real
  OTLP wire — verified live (real `NodeSDK`, real loopback llama.cpp-shaped SSE
  server, real adapter, real collector), not assumed.
- TTFT/TPS/token totals are genuine measurements (the test asserts real usage
  values `7`/`5` and a real `traceId`), not echoes.
- The composition-root ordering change is the _correct_ spec-conforming fix,
  and it also future-proofs any other adapter that creates instruments in its
  constructor.
- Zero regression: the 10 existing inference unit tests run against the NOOP
  path unchanged.

**Negative / follow-ups**

- **G4c3 still open** for the remaining lanes: journal (`cases.journal.append`),
  HTTP (`cases.http.request`), SSE (`cases.stream.publish`), audit
  (`cases.audit.inspect`) + the `cases_journal_*` / `cases_sse_*` metrics. The
  local-port + post-`start()`-construction pattern generalizes directly.
- **`/metrics` (Prometheus pull) still open** — needs
  `@opentelemetry/exporter-prometheus`; OTLP-HTTP metric _push_ is already
  wired.

## Alternatives considered

- **A dedicated `slices/run/ports/inference-telemetry.ts` port.** Rejected — the
  adapter is in the same slice as the existing `RunTelemetry` port; a second
  near-identical port is needless duplication. One shared port per slice.
- **Have the adapter import `@cases/observability`'s types directly.** Permitted
  by depcruise (`adapters/` is not `core-no-framework`-restricted) but rejected
  for consistency with the orchestrator and to keep the NOOP fallback shared.
- **`Date.now()`/`ClockPort` for TTFT/TPS.** Rejected — breaks high-resolution
  timing and, for the `ClockPort`, the invariant is meant for domain
  bookkeeping, not network latency measurement.
- **Add `prompt_tokens` to the public `InferenceFrame`.** Rejected — widens the
  port contract for a telemetry-only concern; the adapter already has a private
  SSE handler.

## Evidence

- **Live wire test** (`tests/integration/llamacpp-inference-telemetry.test.ts`,
  2 cases over a real local OTLP HTTP sink + a real loopback llama.cpp SSE
  server):
  - _successful stream_ — decoded `/v1/traces` carries
    `cases.inference.discover` (top-level, `cases.model.server` attribute),
    `cases.inference.connect` (nested, non-empty `parentSpanId`), and
    `cases.inference.stream` (`cases.model.id` + `gen_ai.operation.name=chat` +
    real `gen_ai.usage.output_tokens=7` / `input_tokens=5`, 32-hex `traceId`).
    Decoded `/v1/metrics` carries the TTFT + TPS histograms and the
    input/output token counters, with `cases.model.id` as a real attribute
    value (a measurement, not an echo).
  - _failed stream (HTTP 500)_ — the `cases.inference.stream` span still
    exports with `status.code == ERROR`; `cases_inference_stream_errors_total`
    reaches the wire labelled by model.
- **Gate:** full suite green (188 tests / 27 files, +2), eslint 0, depcruise
  0 violations (64 modules), `pnpm typecheck` clean (all packages + web +
  scripts).
