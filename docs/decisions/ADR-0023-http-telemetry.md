# ADR-0023: HTTP-lane telemetry instrumentation (G4c3c)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (governing constraint: spec parity —
spec §Observability requires the `cases.http.request` span; live proofs over
mocks).

## Context

The control plane exposes a Fastify HTTP surface (`buildApp` in
`apps/control-plane/src/bootstrap/app.ts`). The spec (§Observability, the
`cases.http.request` row) asks for a **span-only** signal — one span per
HTTP request carrying the method, the (low-cardinality) route template, the
run correlation id, and the final response status. No HTTP metrics in this row.

Two design pressures:

1. **Route template, not raw path.** Emitting `http.route` from the raw URL
   would be unbounded cardinality (every `:runId` is a distinct route). The
   spec wants the _template_. Fastify 5.12 exposes the matched template at
   `request.routeOptions.url` (e.g. `/api/v1/runs/:runId`), which is `undefined`
   for unmatched routes (the notFoundHandler path).
2. **SSE `hijack()` bypasses `onResponse`.** The SSE stream routes call
   `reply.hijack()`, which detaches the reply from Fastify's response
   lifecycle — so an `onResponse` hook never runs for them, and a span opened
   per-request would leak (never closed) on every stream. The close point must
   work for _both_ normal replies and hijacked ones.

## Decision

Add a single `onRequest` hook in `buildApp`, gated on
`options.telemetry !== undefined` (so `buildApp` stays inert when no telemetry
is supplied — the unit-test and shell-only paths):

```ts
app.addHook("onRequest", async (request, reply) => {
  const route = request.routeOptions?.url; // template | undefined
  const runId = (request.params as Record<string, string> | undefined)?.["runId"];
  const span = telemetry.tracer().startSpan("cases.http.request", {
    "http.method": request.method,
    ...(route ? { "http.route": route } : {}),
    ...(runId ? { "cases.run.id": runId } : {})
  });
  reply.raw.on("close", () => {
    span.setAttributes({ "http.response.status_code": reply.statusCode });
    span.end();
  });
});
```

### Why `reply.raw.on("close")`, not `onResponse`

`close` fires on the raw `ServerResponse` for **both** normal replies (after
the body is flushed) and hijacked SSE streams (when the socket ends), and
under `app.inject` as well as real `listen` (confirmed in light-my-request
6.6.0 `response.js`). `onResponse` does not. This is the same "close off the
raw socket" reasoning the SSE lanes need. One span per request, one `close`
listener per request — the `close` closure captures the span directly, so no
`WeakMap` is needed.

### Why the hook is `async` (the load-bearing detail)

**A _synchronous_ `onRequest` (or `onSend`) hook hangs every real-socket
request in this project.** This was reproduced outside vitest, outside the OTel
SDK, with a trivial `() => {}` hook: no-hook → 200 in ~18ms; sync `onRequest`
→ hang; **async** `onRequest` → 200 in ~2ms; sync `onSend` → hang; sync
`onResponse` → fine. So the hook must be declared `async` (returning a
promise) even though its body is synchronous. The existing
`onSend` (permissions-policy) hook in the same file is already `async`, which
is why the baseline tests never exposed this. The cause is a Fastify 5.12.5 /
Node 24 interaction in the hook-chain dispatch for real (non-inject) sockets;
it does not affect `app.inject`, which is why unit tests were green while the
live-wire test hung.

### Span attributes (exact spec names)

| Attribute                   | Source                     | Always?                   |
| --------------------------- | -------------------------- | ------------------------- |
| span name                   | literal                    | `cases.http.request`      |
| `http.method`               | `request.method`           | yes                       |
| `http.route`                | `request.routeOptions.url` | only when a route matched |
| `cases.run.id`              | `request.params["runId"]`  | only when present         |
| `http.response.status_code` | `reply.statusCode`         | on close                  |

`http.route` is deliberately omitted for unmatched routes (bounded
cardinality); the 404 is still spanned. A _handler_ 404 (URL matches the
route but the handler throws `RunNotFoundError`) does carry the template,
because the route matched.

### `startSpan` in the canonical port

The port's `TelemetryTracer` had no `startSpan` before G4c3c (spans were
entered via `runInSpan`). This row needs a span that stays **open across two
lifecycle points** (opened in `onRequest`, closed on socket `close`) and is
not bound to an ambient `context.with` — so `startSpan` returns the open
`TelemetrySpan` handle. The NOOP surface returns an inert span; the OTel
adapter wraps a real `api.Span` (the `toPortSpan` bridge).

### Hook ordering

Registered **before** the rate-limit plugin so a `429` response also gets a
`cases.http.request` span.

## Consequences

- **Every HTTP request is spanned** in one hook — no per-route changes, no
  per-call-site scatter.
- **SSE-safe:** hijacked stream routes close their span off the raw socket;
  no span leak on the stream path.
- **`buildApp` stays inert** when `options.telemetry` is absent (shell/unit
  paths unchanged).
- **The `async` hook is mandatory** — a sync `onRequest`/`onSend` hook hangs
  real-socket requests in this environment. Any future hook in this file must
  be `async`.
- **Live-proof required:** one integration case stands up a real
  `OtelObservability` (real `NodeSDK`) + a real OTLP collector + `buildApp`
  with `telemetry` wired + real `listen` + real `fetch`, and asserts the
  decoded wire carries `cases.http.request` with the right attributes for a
  `202` POST, a `200` GET (with `cases.run.id`), an unknown-route `404` (no
  `http.route`), and a handler `404` (with `http.route`). 5 integration cases;
  full gate green (195 tests / 29 files).

## Alternatives considered

- **`onResponse` hook for the close point.** Rejected: SSE `hijack()` bypasses
  it → leaked spans on every stream.
- **`reply.raw.on("finish")`.** Rejected: `finish` fires when the response is
  _sent_, which for a hijacked SSE stream can be ambiguous (the socket is
  held open); `close` is the terminal event for both paths.
- **Instrument each route.** Rejected: scatters across the run/SSE routes; the
  spec asks for one HTTP signal.
- **Sync `onRequest` hook.** Rejected: hangs real-socket requests (see above).
