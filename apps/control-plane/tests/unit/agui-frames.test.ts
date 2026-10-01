import { describe, expect, it } from "vitest";
import type { AgUiFrame } from "../../src/bootstrap/agui-frames.js";
import { isTerminalEventType, mapToAgUiFrame } from "../../src/bootstrap/agui-frames.js";
import type { StoredEvent } from "@cases/event-journal";

function stored(
  seq: number,
  type: string,
  data: Record<string, unknown>,
  runId = "run-1"
): StoredEvent {
  return {
    specversion: "1.0",
    id: `evt-${seq}`,
    source: "urn:cases:control-plane",
    type: type as StoredEvent["type"],
    subject: `runs/${runId}`,
    time: "2026-09-30T21:00:00.000Z",
    datacontenttype: "application/json",
    dataschema: `https://cases.dev/schemas/event-payloads.schema.json#x`,
    correlationId: runId,
    runId,
    policyVersion: "cases.dev/v1@1.0.0",
    data: data as StoredEvent["data"],
    sequence: seq,
    previousHash: "h",
    eventHash: "h"
  };
}

/** The first frame of the mapping (most events produce exactly one). */
function frameOf(...args: Parameters<typeof mapToAgUiFrame>): AgUiFrame {
  const frames = mapToAgUiFrame(...args);
  const first = frames[0];
  if (first === undefined) throw new Error("expected at least one frame");
  return first;
}

function dataOf(frame: AgUiFrame): Record<string, unknown> {
  return JSON.parse(frame.data) as Record<string, unknown>;
}

describe("mapToAgUiFrame", () => {
  it("maps requested to RUN_STARTED with the run id", () => {
    const frame = frameOf(stored(1, "cases.run.requested.v1", { mandate: {} }));
    expect(frame.event).toBe("RUN_STARTED");
    expect(frame.id).toBe(1);
    const d = dataOf(frame);
    expect(d["type"]).toBe("RUN_STARTED");
    expect(d["runId"]).toBe("run-1");
  });

  it("suppresses RUN_STARTED when emitRunStarted is false", () => {
    expect(mapToAgUiFrame(stored(1, "cases.run.requested.v1", { mandate: {} }), false)).toEqual([]);
  });

  it("carries the user prompt in RUN_STARTED metadata (ADR-0012)", () => {
    const frame = frameOf(
      stored(1, "cases.run.requested.v1", {
        mandate: { userPrompt: "Explain this function." }
      })
    );
    const d = dataOf(frame);
    const meta = d["metadata"] as Record<string, unknown> | undefined;
    expect(meta?.["userPrompt"]).toBe("Explain this function.");
  });

  it("omits metadata when the prompt is missing or empty (ADR-0012 fallback)", () => {
    const noMandate = dataOf(frameOf(stored(1, "cases.run.requested.v1", {})));
    expect(noMandate["metadata"]).toBeUndefined();

    const empty = dataOf(
      frameOf(stored(1, "cases.run.requested.v1", { mandate: { userPrompt: "" } }))
    );
    expect(empty["metadata"]).toBeUndefined();

    const nonString = dataOf(
      frameOf(stored(1, "cases.run.requested.v1", { mandate: { userPrompt: 42 } }))
    );
    expect(nonString["metadata"]).toBeUndefined();
  });

  it("maps message lifecycle to TEXT_MESSAGE_* frames", () => {
    const start = frameOf(
      stored(2, "cases.message.started.v1", { messageId: "m1", role: "assistant" })
    );
    const content = frameOf(
      stored(3, "cases.message.content-appended.v1", { messageId: "m1", text: "hello" })
    );
    const end = frameOf(
      stored(4, "cases.message.completed.v1", { messageId: "m1", finishReason: "stop" })
    );
    expect(start.event).toBe("TEXT_MESSAGE_START");
    expect(dataOf(start)["messageId"]).toBe("m1");
    expect(dataOf(start)["role"]).toBe("assistant");
    expect(content.event).toBe("TEXT_MESSAGE_CONTENT");
    expect(dataOf(content)["delta"]).toBe("hello");
    expect(end.event).toBe("TEXT_MESSAGE_END");
    expect(dataOf(end)["messageId"]).toBe("m1");
  });

  it("emits a cases.message.result CUSTOM frame after TEXT_MESSAGE_END (ADR-0013)", () => {
    const frames = mapToAgUiFrame(
      stored(4, "cases.message.completed.v1", { messageId: "m1", finishReason: "length" })
    );
    expect(frames).toHaveLength(2);
    expect(frames[0]?.event).toBe("TEXT_MESSAGE_END");
    expect(frames[0]?.id).toBe(4);
    const result = frames[1];
    expect(result?.event).toBe("CUSTOM");
    // Derived frame: no id — must not advance the SSE replay position.
    expect(result?.id).toBeNull();
    const d = dataOf(result!);
    expect(d["name"]).toBe("cases.message.result");
    const v = d["value"] as Record<string, unknown>;
    expect(v["messageId"]).toBe("m1");
    expect(v["finishReason"]).toBe("length");
    expect(v["reasoningActive"]).toBe(false);
  });

  it("carries the tracked reasoning flag in the result frame (ADR-0013)", () => {
    const frames = mapToAgUiFrame(
      stored(4, "cases.message.completed.v1", { messageId: "m1", finishReason: "stop" }),
      true,
      true
    );
    const d = dataOf(frames[1]!);
    const v = d["value"] as Record<string, unknown>;
    expect(v["reasoningActive"]).toBe(true);
    expect(v["finishReason"]).toBe("stop");
  });

  it("maps usage and timing to CUSTOM cases.telemetry frames", () => {
    const usage = frameOf(
      stored(5, "cases.inference.usage-recorded.v1", {
        usage: { inputTokens: 12, outputTokens: 34 }
      })
    );
    expect(usage.event).toBe("CUSTOM");
    const uv = dataOf(usage)["value"] as Record<string, unknown>;
    expect(uv["inputTokens"]).toBe(12);
    expect(uv["outputTokens"]).toBe(34);
    expect(uv["totalTokens"]).toBeUndefined();

    const timing = frameOf(
      stored(6, "cases.inference.timing-recorded.v1", {
        timings: { timeToFirstTokenMs: 42, totalMs: 1000, tokensPerSecond: 99 }
      })
    );
    const tv = dataOf(timing)["value"] as Record<string, unknown>;
    expect(tv["timeToFirstTokenMs"]).toBe(42);
    expect(tv["totalMs"]).toBe(1000);
    expect(tv["tokensPerSecond"]).toBe(99);
  });

  it("maps terminals: completed/cancelled → RUN_FINISHED, failed → RUN_ERROR", () => {
    const done = frameOf(
      stored(7, "cases.run.completed.v1", {
        terminalReason: "completed",
        usage: { totalTokens: 46 }
      })
    );
    expect(done.event).toBe("RUN_FINISHED");
    expect((dataOf(done)["result"] as Record<string, unknown>)["outcome"]).toBe("success");

    const cancelled = frameOf(stored(8, "cases.run.cancelled.v1", { terminalReason: "cancelled" }));
    expect(cancelled.event).toBe("RUN_FINISHED");
    expect((dataOf(cancelled)["result"] as Record<string, unknown>)["outcome"]).toBe("cancelled");

    const failed = frameOf(
      stored(9, "cases.run.failed.v1", {
        terminalReason: "failed",
        errorCode: "inference-error",
        safeSummary: "boom"
      })
    );
    expect(failed.event).toBe("RUN_ERROR");
    expect(dataOf(failed)["code"]).toBe("inference-error");
    expect(dataOf(failed)["message"]).toBe("boom");
  });

  it("returns no frames for journal-only event types", () => {
    expect(mapToAgUiFrame(stored(1, "cases.run.admitted.v1", { policyVersion: "x" }))).toEqual([]);
    expect(
      mapToAgUiFrame(
        stored(1, "cases.run.cancellation-requested.v1", { reason: "human-requested" })
      )
    ).toEqual([]);
  });

  it("reports terminal event types", () => {
    expect(isTerminalEventType("cases.run.completed.v1")).toBe(true);
    expect(isTerminalEventType("cases.run.cancelled.v1")).toBe(true);
    expect(isTerminalEventType("cases.run.failed.v1")).toBe(true);
    expect(isTerminalEventType("cases.run.requested.v1")).toBe(false);
  });
});
