# ADR-0013: `cases.message.result` CUSTOM frame carries finish reason + reasoning flag

## Status

Accepted (2026-09-30)

## Context

Spec §Required states mandates the GUI render:

- **Truncated by output limit** — requires the assistant message's
  `finishReason` (`stop | length | content_filter | abort | error`).
- **Reasoning active** — requires the boolean
  `reasoningActive` flag (the raw reasoning is never journaled or
  emitted; only the flag, per ADR-0005's invariants).

Both values already exist in the journal:

- `cases.message.completed.v1` → `data.finishReason` (enum, schema
  `messageCompleted`).
- `cases.message.content-appended.v1` → `data.reasoningActive`
  (boolean, schema `messageContentAppended`).

But neither crossed the AG-UI transport: the mapper emitted
`TEXT_MESSAGE_END` with only `{type, runId, messageId}` and dropped
`reasoningActive` from content frames. `@ag-ui/core` 1.0.1's
`TextMessageEndEvent` has no protocol field for a finish reason, and
injecting unknown fields into standard events is less clean than the
protocol's own escape hatch: `CustomEvent`
(`{type: "CUSTOM", name, value: any}`). The mapper already uses exactly
this channel for `cases.telemetry`.

## Decision

The mapper emits one additional CUSTOM frame per message, at
`cases.message.completed.v1`:

```json
{
  "type": "CUSTOM",
  "name": "cases.message.result",
  "runId": "...",
  "value": { "messageId": "m1", "finishReason": "stop", "reasoningActive": true }
}
```

- `finishReason`: the schema enum value from the completed message.
- `reasoningActive`: the **last** value observed on that message's
  content frames (the orchestrator already records the boolean per
  batch; the journal carries it per appended event, and the last one
  before completion is the message-level truth). The mapper learns it
  from the immediately preceding content events in the same stream —
  tracked via a small per-stream memo in the mapper caller (the SSE
  route), which passes the flag in; the mapper itself stays pure and
  takes it as an explicit parameter.
- `reasoningActive` is `false` when the message had no content frames
  with the flag set.
- The derived frame carries **no SSE `id:` line** (`AgUiFrame.id: null`):
  it is derived from the same journal event as the `TEXT_MESSAGE_END`
  frame, so it must not advance the client's Last-Event-ID. A disconnect
  after it resumes at the same sequence and re-skips the whole journal
  event — both frames replay together or not at all.
- The web reducer consumes the frame: `finishReason === "length"` →
  "Truncated by output limit" state; `reasoningActive === true` →
  "Reasoning active" state (cleared when the message ends).

This is the smallest safe adaptation: one additive CUSTOM frame using
the protocol's own channel, no changes to standard frames, journal
shapes, API surface, or any constitutional boundary.

## Consequences

- The GUI can render every remaining required state from the wire
  alone (truncated, reasoning active), including on durable replay —
  the frame is derived from durable events.
- `agui-frames.ts` gains one pure option parameter (backward
  compatible; defaults to `false`).
- Unit tests cover: frame presence, finishReason passthrough,
  reasoningActive from the last content frame, and the no-content
  default.
