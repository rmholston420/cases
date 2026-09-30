/**
 * SqliteEventJournal integration tests (real SQLite, :memory:).
 *
 * These exercise the durable hash chain and run lifecycle projection —
 * paths the InMemoryJournal-based orchestrator tests never touch.
 * Regression coverage for two latent bugs:
 *  1. The INSERT INTO runs statement was missing its VALUES clause
 *     (SQLite error 12, "incomplete input") — every append threw.
 *  2. The runs lifecycle projection was a no-op — runs stayed
 *     status='requested' forever in the durable table.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import {
  GENESIS_HASH,
  InMemoryJournal,
  SqliteEventJournal,
  type DomainEventInput,
  type EventJournalPort
} from "@cases/event-journal";

const RUN_ID = "run-test-0001";

function makeInput(
  seq: number,
  type: DomainEventInput["type"],
  data: Record<string, unknown>,
  runId = RUN_ID
): DomainEventInput {
  return {
    id: `evt-${runId}-${seq}`,
    type,
    subject: `runs/${runId}`,
    time: `2026-09-30T20:00:0${seq}.000Z`,
    dataschema: `urn:cases:schema:${type}`,
    correlationId: runId,
    runId,
    policyVersion: "cases.dev/v1@1.0.0",
    data
  };
}

function lifecycleInputs(): DomainEventInput[] {
  return [
    makeInput(1, "cases.run.requested.v1", { requestedAt: "2026-09-30T20:00:01.000Z" }),
    makeInput(2, "cases.run.admitted.v1", {
      admissionDecision: { status: "admitted", budget: null }
    }),
    makeInput(3, "cases.run.started.v1", { leaseId: "lease-1", model: "test-model" }),
    makeInput(4, "cases.message.started.v1", { messageId: "m-1", role: "assistant" }),
    makeInput(5, "cases.message.content-appended.v1", {
      messageId: "m-1",
      delta: "pong"
    }),
    makeInput(6, "cases.message.completed.v1", { messageId: "m-1" }),
    makeInput(7, "cases.run.completed.v1", { terminalReason: "completed" })
  ];
}

describe("SqliteEventJournal", () => {
  let journal: EventJournalPort & { readRun(runId: string): unknown };
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cases-journal-"));
    journal = new SqliteEventJournal({ file: join(tmp, "journal.sqlite") });
  });

  afterEach(async () => {
    await journal.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("persists a full lifecycle with a contiguous hash chain", async () => {
    for (const input of lifecycleInputs()) {
      await journal.append(input);
    }

    const events = await journal.read(RUN_ID);
    expect(events).toHaveLength(7);
    expect(events.map((e) => e.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);

    // Chain: genesis -> each previous_hash equals the prior event_hash.
    const stored = events as unknown as Array<{ previousHash: string; eventHash: string }>;
    expect(stored[0]?.previousHash).toBe(GENESIS_HASH);
    for (let i = 1; i < stored.length; i += 1) {
      expect(stored[i]?.previousHash).toBe(stored[i - 1]?.eventHash);
    }
  });

  it("projects run lifecycle columns from run events", async () => {
    for (const input of lifecycleInputs()) {
      await journal.append(input);
    }

    const run = (
      journal as unknown as { readRun(id: string): Record<string, unknown> | undefined }
    ).readRun(RUN_ID);
    expect(run?.status).toBe("completed");
    expect(run?.terminalReason).toBe("completed");
    expect(run?.startedAt).toBe("2026-09-30T20:00:03.000Z");
    expect(run?.endedAt).toBe("2026-09-30T20:00:07.000Z");
    expect(run?.lastSequence).toBe(7);
  });

  it("projects failed and cancelled terminals", async () => {
    await journal.append(makeInput(1, "cases.run.requested.v1", {}));
    await journal.append(makeInput(2, "cases.run.admitted.v1", {}));
    await journal.append(makeInput(3, "cases.run.started.v1", { leaseId: "l", model: "m" }));
    await journal.append(
      makeInput(4, "cases.run.failed.v1", { terminalReason: "failed", errorCode: "inference" })
    );
    let run = (
      journal as unknown as { readRun(id: string): Record<string, unknown> | undefined }
    ).readRun(RUN_ID);
    expect(run?.status).toBe("failed");
    expect(run?.terminalReason).toBe("failed");
    expect(run?.endedAt).toBe("2026-09-30T20:00:04.000Z");

    // A second run to exercise the cancelled terminal independently.
    await journal.append(makeInput(1, "cases.run.requested.v1", {}, "run-2"));
    await journal.append(
      makeInput(2, "cases.run.cancellation-requested.v1", { reason: "human-requested" }, "run-2")
    );
    await journal.append(
      makeInput(3, "cases.run.cancelled.v1", { terminalReason: "cancelled" }, "run-2")
    );
    run = (
      journal as unknown as { readRun(id: string): Record<string, unknown> | undefined }
    ).readRun("run-2");
    expect(run?.status).toBe("cancelled");
    expect(run?.terminalReason).toBe("cancelled");
  });

  it("rejects an out-of-order sequence with SequenceMismatchError", async () => {
    await journal.append(makeInput(1, "cases.run.requested.v1", {}));
    await expect(
      (
        journal as unknown as {
          appendExpected<T>(input: DomainEventInput<T>, expectedSequence: number): Promise<unknown>;
        }
      ).appendExpected(makeInput(5, "cases.run.completed.v1", {}), 3)
    ).rejects.toThrow(/sequence/i);
  });

  it("supports idempotency keys", async () => {
    const input: DomainEventInput & { idempotencyKey: string } = {
      ...makeInput(1, "cases.run.requested.v1", {}),
      idempotencyKey: "key-1"
    };
    const first = await journal.appendIdempotent(input);
    expect(first.alreadyApplied).toBe(false);
    expect(await journal.hasIdempotencyKey(RUN_ID, "key-1")).toBe(true);
    expect(await journal.hasIdempotencyKey(RUN_ID, "key-2")).toBe(false);
    // Re-append with the same key is a no-op (returns the existing event).
    const second = await journal.appendIdempotent(input);
    expect(second.alreadyApplied).toBe(true);
    expect(second.event.id).toBe(first.event.id);
    expect(await journal.lastSequence(RUN_ID)).toBe(1);
  });

  it("reopens a durable file and continues the chain", async () => {
    await journal.append(makeInput(1, "cases.run.requested.v1", {}));
    await journal.append(makeInput(2, "cases.run.admitted.v1", {}));
    await journal.close();

    const reopened = new SqliteEventJournal({ file: join(tmp, "journal.sqlite") });
    expect(await reopened.lastSequence(RUN_ID)).toBe(2);
    await reopened.append(makeInput(3, "cases.run.started.v1", { leaseId: "l", model: "m" }));

    const events = await reopened.read(RUN_ID);
    expect(events).toHaveLength(3);
    const stored = events as unknown as Array<{ previousHash: string; eventHash: string }>;
    expect(stored[2]?.previousHash).toBe(stored[1]?.eventHash);

    await reopened.close();
  });

  it("matches InMemoryJournal event storage", async () => {
    const mem = new InMemoryJournal();
    for (const input of lifecycleInputs()) {
      await journal.append(input);
      await mem.append(input);
    }
    const durable = await journal.read(RUN_ID);
    const memory = await mem.read(RUN_ID);
    expect(durable.map((e) => [e.sequence, e.type, e.id])).toEqual(
      memory.map((e) => [e.sequence, e.type, e.id])
    );
  });
});
