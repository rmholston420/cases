import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@cases/event-journal";
import { isTerminalEventType, mapToAgUiFrame } from "../../src/bootstrap/agui-frames.js";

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

function dataOf(frame: NonNullable<ReturnType<typeof mapToAgUiFrame>>): Record<string, unknown> {
  return JSON.parse(frame.data) as Record<string, unknown>;
}

describe("mapToAgUiFrame", () => {
  it("maps requested to RUN_STARTED with the run id", () => {
    const frame = mapToAgUiFrame(stored(1, "cases.run.requested.v1", { mandate: {} }));
    expect(frame).not.toBeNull();
    const d = dataOf(frame!);
    expect(frame!.event).toBe("RUN_STARTED");
    expect(frame!.id).toBe(1);
    expect(d["type"]).toBe("RUN_STARTED");
    expect(d["runId"]).toBe("run-1");
  });

  it("suppresses RUN_STARTED when emitRunStarted is false", () => {
    expect(mapToAgUiFrame(stored(1, "cases.run.requested.v1", { mandate: {} }), false)).toBeNull();
  });

  it("carries the user prompt in RUN_STARTED metadata (ADR-0012)", () => {
    const frame = mapToAgUiFrame(
      stored(1, "cases.run.requested.v1", {
        mandate: { userPrompt: "Explain this function." }
      })
    );
    const d = dataOf(frame!);
    const meta = d["metadata"] as Record<string, unknown> | undefined;
    expect(meta?.["userPrompt"]).toBe("Explain this function.");
  });

  it("omits metadata when the prompt is missing or empty (ADR-0012 fallback)", () => {
    const noMandate = dataOf(mapToAgUiFrame(stored(1, "cases.run.requested.v1", {}))!);
    expect(noMandate["metadata"]).toBeUndefined();

    const empty = dataOf(
      mapToAgUiFrame(stored(1, "cases.run.requested.v1", { mandate: { userPrompt: "" } }))!
    );
    expect(empty["metadata"]).toBeUndefined();

    const nonString = dataOf(
      mapToAgUiFrame(stored(1, "cases.run.requested.v1", { mandate: { userPrompt: 42 } }))!
    );
    expect(nonString["metadata"]).toBeUndefined();
  });

  it("maps message lifecycle to TEXT_MESSAGE_* frames", () => {
    const start = mapToAgUiFrame(
      stored(2, "cases.message.started.v1", { messageId: "m1", role: "assistant" })
    );
    const content = mapToAgUiFrame(
      stored(3, "cases.message.content-appended.v1", { messageId: "m1", text: "hello" })
    );
    const end = mapToAgUiFrame(
      stored(4, "cases.message.completed.v1", { messageId: "m1", finishReason: "stop" })
    );
    expect(start!.event).toBe("TEXT_MESSAGE_START");
    expect(dataOf(start!)["messageId"]).toBe("m1");
    expect(dataOf(start!)["role"]).toBe("assistant");
    expect(content!.event).toBe("TEXT_MESSAGE_CONTENT");
    expect(dataOf(content!)["delta"]).toBe("hello");
    expect(end!.event).toBe("TEXT_MESSAGE_END");
    expect(dataOf(end!)["messageId"]).toBe("m1");
  });

  it("maps usage and timing to CUSTOM cases.telemetry frames", () => {
    const usage = mapToAgUiFrame(
      stored(5, "cases.inference.usage-recorded.v1", {
        usage: { inputTokens: 12, outputTokens: 34 }
      })
    );
    expect(usage!.event).toBe("CUSTOM");
    const uv = dataOf(usage!)["value"] as Record<string, unknown>;
    expect(uv["inputTokens"]).toBe(12);
    expect(uv["outputTokens"]).toBe(34);
    expect(uv["totalTokens"]).toBeUndefined();

    const timing = mapToAgUiFrame(
      stored(6, "cases.inference.timing-recorded.v1", {
        timings: { timeToFirstTokenMs: 42, totalMs: 1000, tokensPerSecond: 99 }
      })
    );
    const tv = dataOf(timing!)["value"] as Record<string, unknown>;
    expect(tv["timeToFirstTokenMs"]).toBe(42);
    expect(tv["totalMs"]).toBe(1000);
    expect(tv["tokensPerSecond"]).toBe(99);
  });

  it("maps terminals: completed/cancelled → RUN_FINISHED, failed → RUN_ERROR", () => {
    const done = mapToAgUiFrame(
      stored(7, "cases.run.completed.v1", {
        terminalReason: "completed",
        usage: { totalTokens: 46 }
      })
    );
    expect(done!.event).toBe("RUN_FINISHED");
    expect((dataOf(done!)["result"] as Record<string, unknown>)["outcome"]).toBe("success");

    const cancelled = mapToAgUiFrame(
      stored(8, "cases.run.cancelled.v1", { terminalReason: "cancelled" })
    );
    expect(cancelled!.event).toBe("RUN_FINISHED");
    expect((dataOf(cancelled!)["result"] as Record<string, unknown>)["outcome"]).toBe("cancelled");

    const failed = mapToAgUiFrame(
      stored(9, "cases.run.failed.v1", {
        terminalReason: "failed",
        errorCode: "inference-error",
        safeSummary: "boom"
      })
    );
    expect(failed!.event).toBe("RUN_ERROR");
    expect(dataOf(failed!)["code"]).toBe("inference-error");
    expect(dataOf(failed!)["message"]).toBe("boom");
  });

  it("returns null for journal-only event types", () => {
    expect(mapToAgUiFrame(stored(1, "cases.run.admitted.v1", { policyVersion: "x" }))).toBeNull();
    expect(
      mapToAgUiFrame(
        stored(1, "cases.run.cancellation-requested.v1", { reason: "human-requested" })
      )
    ).toBeNull();
  });

  it("reports terminal event types", () => {
    expect(isTerminalEventType("cases.run.completed.v1")).toBe(true);
    expect(isTerminalEventType("cases.run.cancelled.v1")).toBe(true);
    expect(isTerminalEventType("cases.run.failed.v1")).toBe(true);
    expect(isTerminalEventType("cases.run.requested.v1")).toBe(false);
  });
});
