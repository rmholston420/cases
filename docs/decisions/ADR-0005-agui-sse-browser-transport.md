# ADR-0005: AG-UI SSE browser transport

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The specification requires AG-UI-compatible Server-Sent Events for the
browser GUI, with RFC 9457 Problem Details for error responses.

## Decision

- The control plane exposes `GET /v1/events` (and per-slice event streams)
  as SSE. Event framing follows the AG-UI protocol: each SSE `data:`
  payload is a JSON event envelope (`type`, `timestamp`, `data`) compatible
  with `@ag-ui/core` event types.
- The GUI (React) consumes the stream with a thin client that parses
  SSE frames, maintains a client-side event log, and renders state from
  AG-UI message/state-update events.
- Errors on non-SSE endpoints return RFC 9457 `application/problem+json`
  (Fastify error handler maps domain errors to problem details with
  `type`, `title`, `status`, `detail`, and a stable `code`).
- SSE streams are owned by the client's `session` (a per-connection
  UUIDv7); disconnect cancels the subscription, and the GUI may resume
  with `Last-Event-ID` (server replays from the journal seq).
- SSE responses disable all proxy buffering headers
  (`Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`).

## Consequences

- The browser never talks to llama.cpp; all model traffic is server-side.
- Event delivery is at-least-once; the client deduplicates by event id.
