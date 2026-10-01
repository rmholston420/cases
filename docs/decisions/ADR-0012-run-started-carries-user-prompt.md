# ADR-0012: RUN_STARTED frame carries the user prompt in AG-UI metadata

## Status

Accepted (2026-09-30)

## Context

Spec §User workflow step 10: after a browser reload, the user "opens the
durable run and replays its normalized event history." The GUI must
reconstruct the conversation — user prompt **and** streamed assistant
response — from the replayed event stream alone, because the server owns
run truth and the browser holds no state across reload.

Recon of the wire contract found the prompt was unreachable from the
browser:

- `GET /api/v1/runs/{id}` returns exactly the OpenAPI `Run` schema
  (= `RunRecord`: id, threadId, status, model, policyVersion,
  requestedAt, terminalReason, queuePosition). No prompt, no output.
- The AG-UI mapper (ADR-0005) drops everything but `runId` from
  `cases.run.requested.v1` when emitting `RUN_STARTED`. The prompt lives
  only in the journal payload (`runRequested.mandate.userPrompt`), which
  has no AG-UI transport form.

The spec's `RUN_STARTED` example shows `{type, runId}` but does not
prohibit additional fields, and `@ag-ui/core` 1.0.1's `RunStartedEvent`
includes the protocol-standard optional `metadata` field
(`Metadata = Record<string, unknown>`) on every event.

## Decision

`mapToAgUiFrame` emits the user prompt on the `RUN_STARTED` frame in the
standard `metadata` container:

```json
{ "type": "RUN_STARTED", "runId": "...", "metadata": { "userPrompt": "..." } }
```

- Source: the already-stored `cases.run.requested.v1` payload
  (`data.mandate.userPrompt`). No orchestrator, journal, or API change.
- Emitted only when the payload carries a non-empty string prompt;
  otherwise the frame is unchanged (backward compatible with any client
  that ignores unknown fields).
- The browser decoder reads `metadata.userPrompt` and rebuilds the user
  bubble on replay.
- Rendering safety still applies: the prompt is rendered as escaped text
  (spec §Rendering safety), never as HTML.

This is the smallest safe adaptation: one additive, standards-conformant
field on one frame; no new endpoint, no journal shape change, no
constitutional or security boundary touched (the prompt is content the
user themselves submitted to this loopback-only system).

## Consequences

- Reload → open durable run → replay reconstructs the full
  conversation, satisfying spec workflow steps 9–10 without a browser
  cache or a second API surface.
- `RUN_STARTED` frame size grows by the prompt length (bounded by the
  128 KiB user-message limit); acceptable over loopback.
- Unit tests for the frame mapper must cover the metadata presence and
  the no-prompt fallback.
