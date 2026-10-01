# ADR-0024: SSE-lane telemetry instrumentation (G4c3d)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §Observability requires the SSE-lane `cases.stream.publish` span and the
`cases_sse_*` metrics; live proofs over mocks).
**Related:** ADR-0021 (inference), ADR-0022 (journal), ADR-0023 (HTTP), ADR-0018 (OTel
adapter), ADR-0019 (telemetry port), ADR-0013 (id-less SSE frames)

## Context

The observability spec's SSE lane requires three signals per stream connection:

- a `cases.stream.publish` span covering the lifetime of one SSE stream;
- `cases_sse_connections_active` — how many streams are open right now;
- `cases_sse_reconnections_total` — how many streams were resumed with a
  `Last-Event-ID` (a client reconnection, spec §Replay).

The single SSE call-site is the replay/tail route in `bootstrap/run-routes.ts`
(`GET /api/v1/runs/:runId/events`). It calls `reply.hijack()`, which takes the
raw socket over and **bypasses Fastify's `onResponse` hook entirely** — so, by
the exact same reasoning as the HTTP lane (ADR-0023), the span cannot be closed
by any global hook. It must be closed by the route itself, off the point where
the route knows the stream is over.

There is one such funnel: `closeStream()`. It is idempotent (`closed` guard)
and is the single exit for both normal completion (terminal event seen →
`closeStream()`) and client disconnect (`onDisconnect()` → `closeStream()`).
That makes it the correct — and unique — place to end the span and to
decrement the active gauge.

## Decision

1. **Composition-layer helper.** Add `bootstrap/sse-telemetry.ts` exposing a
   small `SseTelemetry` surface:
   - `publish(): TelemetrySpan` — open the `cases.stream.publish` span;
   - `connectionOpen(runId, reconnected)` — `+1` on the active gauge; when
     `reconnected`, `+1` on the reconnect counter;
   - `connectionClose(span, runId, status, framesSent)` — set the span's
     `cases.run.id`, `cases.stream.status`, `cases.stream.frames_sent` and end
     it; `−1` on the active gauge.

   It lives in `bootstrap/` (the composition layer) and imports the canonical
   `@cases/observability` `Telemetry` port directly — application code never
   imports `@opentelemetry/*` (depcruise `core-no-framework`). When no telemetry
   is wired (shell / unit paths), `createSseTelemetry(undefined)` returns an
   inert NOOP surface, so the route body is unchanged on those paths.

2. **Instruments are up-down + counter, created at construction.**
   `cases_sse_connections_active` is an **up-down counter** (`+1`/`−1`), used
   as a portable gauge: OTel 0.222's synchronous API has no plain gauge, so an
   up-down counter recorded per event is the portable gauge shape.
   `cases_sse_reconnections_total` is a monotonic counter. Both are created in
   the `SseTelemetry` constructor and the instance is built in the composition
   root **after** `observability.start()` (the ADR-0021 post-`start()` ordering
   — instruments must not be created before the SDK is live).

3. **Route wiring (`run-routes.ts`).**
   - On open (right before `writeHead`): `sse.publish()` opens the span and
     `sse.connectionOpen(runId, afterSequence > 0)` bumps the gauge. `afterSequence
     > 0` is the reconnection signal — the handler only sets it when a
     `Last-Event-ID` header was supplied and parsed.
   - The `send()` helper counts frames (`framesSent`), so the span records the
     real number of frames this connection emitted.
   - In `closeStream()`: `sse.connectionClose(publishSpan, runId,
     terminalSeen ? "completed" : "disconnected", framesSent)` ends the span
     and decrements the gauge. `terminalSeen` distinguishes a clean end from a
     client disconnect.

4. **Reconnection detection is header-derived, not span-derived.** A stream
   resumed with a `Last-Event-ID` is the spec's reconnection; the route already
   parses that header into `afterSequence`, so the counter fires off the same
   signal with no extra parsing.

## Alternatives considered

- **A global `onResponse`/`onClose` hook for the span.** Rejected — the SSE
  route calls `reply.hijack()`, bypassing `onResponse`; a global hook would
  never see the stream end (and the HTTP lane's ADR-0023 already proved the
  close must come off the raw socket, which only the route holds).
- **A per-stream `setInterval` gauge poller.** Rejected — an explicit
  `+1`/`−1` up-down counter in the existing open/close points is exact, has no
  sampling window, and reuses the single idempotent `closeStream` funnel.
- **`cases.stream.publish` as the trace root for the run.** Rejected — the run
  already has its own orchestrator span (ADR-0020); the stream span is a
  standalone client-facing span, correlated by `cases.run.id`, not a parent.

## Consequences

- One `cases.stream.publish` span per SSE connection, closed exactly once via
  the idempotent `closeStream` funnel (no leaks, including the disconnect path).
- The active gauge reads the true open-connection count; the reconnect counter
  is a real measurement of `Last-Event-ID` resumes.
- `createSseTelemetry(undefined)` keeps shell / unit tests telemetry-free at
  zero cost; `RunRouteDeps.sseTelemetry` is optional.
- Live proof: `tests/integration/sse-telemetry.test.ts` stands up a real
  `OtelObservability` + `NodeSDK` + OTLP collector + `buildApp` with both the
  HTTP and SSE telemetry wired exactly as `start.ts` does, drives real SSE
  connections over the loopback socket, and decodes the wire — a completed
  replay (span with `cases.stream.status=completed` + `frames_sent`), a
  `Last-Event-ID` resume (reconnect counter on the wire), a mid-run live stream
  (`cases_sse_connections_active` observed at `1`), and exactly one closed span
  per connection (no leaks).

### Lesson: OTLP proto3 JSON encodes `asDouble` as a raw number

While proving this, a test that read metric dataPoints assumed the
`{ "value": N }` wrapper shape and decoded every value as `NaN`. OTLP proto3
JSON instead encodes `asDouble` as a **bare JSON number** and `asInt` as a
**string** — the value is the field itself. The production telemetry was
correct the whole time; only the test-side decode was wrong. Any OTLP-JSON
metric reader in this repo must treat `asDouble`/`asInt` as the value, not a
wrapper.