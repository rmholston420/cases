/**
 * use-run-stream reducer (task 8.5).
 *
 * The reducer is pure and deterministic — the single property that makes
 * reload-replay correct: the same AG-UI frame sequence, whether received
 * live or replayed from the journal, yields an identical final state.
 * These tests pin that property plus the terminal-phase transitions and
 * the ADR-0013 truncation flag.
 */
import { describe, expect, it } from "vitest";
import { reduceStream, type Action, type StreamState } from "./use-run-stream.js";
import { parseAgUiFrame, type AgUiFrame } from "./agui.js";

type FrameSpec = { id: number | null; event: string; data: string };

/** Build typed frames from raw SSE specs (as the control plane emits them). */
function frames(specs: readonly FrameSpec[]): AgUiFrame[] {
  const out: AgUiFrame[] = [];
  for (const s of specs) {
    const f = parseAgUiFrame(s.id === null ? null : String(s.id), s.event, s.data);
    if (f !== null) out.push(f);
  }
  return out;
}

function apply(frames: readonly AgUiFrame[]): StreamState {
  let state: StreamState = { phase: "idle", messages: [] };
  for (const f of frames) {
    const action: Action = { type: "frame", frame: f };
    state = reduceStream(state, action);
  }
  return state;
}

// A representative completed run's AG-UI frame sequence (live or replayed).
const LIVE_SPECS: readonly FrameSpec[] = [
  {
    id: 1,
    event: "RUN_STARTED",
    data: JSON.stringify({
      type: "RUN_STARTED",
      runId: "r-1",
      metadata: { userPrompt: "Say hello" }
    })
  },
  {
    id: 2,
    event: "TEXT_MESSAGE_START",
    data: JSON.stringify({ type: "TEXT_MESSAGE_START", runId: "r-1", messageId: "m-1" })
  },
  {
    id: 3,
    event: "TEXT_MESSAGE_CONTENT",
    data: JSON.stringify({
      type: "TEXT_MESSAGE_CONTENT",
      runId: "r-1",
      messageId: "m-1",
      delta: "Hel"
    })
  },
  {
    id: 4,
    event: "TEXT_MESSAGE_CONTENT",
    data: JSON.stringify({
      type: "TEXT_MESSAGE_CONTENT",
      runId: "r-1",
      messageId: "m-1",
      delta: "lo"
    })
  },
  {
    id: 5,
    event: "TEXT_MESSAGE_END",
    data: JSON.stringify({ type: "TEXT_MESSAGE_END", runId: "r-1", messageId: "m-1" })
  },
  {
    id: null,
    event: "CUSTOM",
    data: JSON.stringify({
      type: "CUSTOM",
      runId: "r-1",
      name: "cases.message.result",
      value: { messageId: "m-1", finishReason: "stop", reasoningActive: false }
    })
  },
  {
    id: null,
    event: "CUSTOM",
    data: JSON.stringify({
      type: "CUSTOM",
      runId: "r-1",
      name: "cases.telemetry",
      value: { totalMs: 420, tokensPerSecond: 118, totalTokens: 12 }
    })
  },
  {
    id: 6,
    event: "RUN_FINISHED",
    data: JSON.stringify({
      type: "RUN_FINISHED",
      runId: "r-1",
      result: { outcome: "success" }
    })
  }
];

describe("reduceStream", () => {
  it("reconstructs a completed run from its frame sequence", () => {
    const state = apply(frames(LIVE_SPECS));
    expect(state.phase).toBe("completed");
    expect(state.userPrompt).toBe("Say hello");
    expect(state.messages).toHaveLength(1);
    const m = state.messages[0]!;
    expect(m.content).toBe("Hello");
    expect(m.completed).toBe(true);
    expect(m.result).toEqual({ messageId: "m-1", finishReason: "stop", reasoningActive: false });
    expect(state.telemetry).toMatchObject({ totalMs: 420, tokensPerSecond: 118 });
  });

  it("is deterministic: live and replayed frames yield identical state", () => {
    const live = apply(frames(LIVE_SPECS));
    const replayed = apply(frames(LIVE_SPECS)); // fresh reducer, same frames
    expect(replayed).toEqual(live);
  });

  it("is deterministic even across interleaved id-less derived frames", () => {
    // A second pass with the same frames but a different starting phase
    // (replay seeds 'replaying' rather than 'idle') still converges on the
    // same terminal phase and message content.
    let state: StreamState = { phase: "replaying", messages: [] };
    for (const f of frames(LIVE_SPECS)) state = reduceStream(state, { type: "frame", frame: f });
    expect(state.phase).toBe("completed");
    expect(state.messages[0]!.content).toBe("Hello");
  });

  it("flags a message truncated by the output limit (ADR-0013)", () => {
    const state = apply(
      frames([
        {
          id: 2,
          event: "TEXT_MESSAGE_START",
          data: '{"type":"TEXT_MESSAGE_START","runId":"r","messageId":"m"}'
        },
        {
          id: 3,
          event: "TEXT_MESSAGE_CONTENT",
          data: '{"type":"TEXT_MESSAGE_CONTENT","runId":"r","messageId":"m","delta":"x"}'
        },
        {
          id: 4,
          event: "TEXT_MESSAGE_END",
          data: '{"type":"TEXT_MESSAGE_END","runId":"r","messageId":"m"}'
        },
        {
          id: null,
          event: "CUSTOM",
          data: '{"type":"CUSTOM","runId":"r","name":"cases.message.result","value":{"messageId":"m","finishReason":"length","reasoningActive":false}}'
        },
        {
          id: 5,
          event: "RUN_FINISHED",
          data: '{"type":"RUN_FINISHED","runId":"r","result":{"outcome":"success"}}'
        }
      ])
    );
    expect(state.messages[0]!.result?.finishReason).toBe("length");
    expect(state.phase).toBe("completed");
  });

  it("surfaces an upstream failure as the failed phase", () => {
    const state = apply(
      frames([
        {
          id: 1,
          event: "RUN_STARTED",
          data: '{"type":"RUN_STARTED","runId":"r","metadata":{"userPrompt":"p"}}'
        },
        {
          id: 2,
          event: "RUN_ERROR",
          data: '{"type":"RUN_ERROR","runId":"r","message":"upstream timeout"}'
        }
      ])
    );
    expect(state.phase).toBe("failed");
    expect(state.errorMessage).toBe("upstream timeout");
  });

  it("keeps the cancelling phase until the terminal frame resolves it", () => {
    let state: StreamState = { phase: "idle", messages: [] };
    state = reduceStream(state, {
      type: "frame",
      frame: frames([
        {
          id: 1,
          event: "RUN_STARTED",
          data: '{"type":"RUN_STARTED","runId":"r","metadata":{"userPrompt":"p"}}'
        }
      ])[0]!
    });
    state = reduceStream(state, { type: "cancel-requested" });
    expect(state.phase).toBe("cancelling");
    state = reduceStream(state, {
      type: "frame",
      frame: frames([
        {
          id: 2,
          event: "RUN_FINISHED",
          data: '{"type":"RUN_FINISHED","runId":"r","result":{"outcome":"cancelled"}}'
        }
      ])[0]!
    });
    expect(state.phase).toBe("cancelled");
  });

  it("moves to the error phase on a transport failure", () => {
    const state = reduceStream(
      { phase: "idle", messages: [] },
      {
        type: "transport-error",
        message: "events stream: HTTP 500"
      }
    );
    expect(state.phase).toBe("error");
    expect(state.errorMessage).toBe("events stream: HTTP 500");
  });

  it("ignores cancel once the run is terminal (idempotent)", () => {
    const state = apply(frames(LIVE_SPECS)); // completed
    const after = reduceStream(state, { type: "cancel-requested" });
    expect(after.phase).toBe("completed"); // sticks
  });
});
