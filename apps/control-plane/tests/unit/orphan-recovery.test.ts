/**
 * G2b: orphan-run recovery — unit tests for recoverOrphanedRuns().
 *
 * A run lane is an orphan when it has events but NO terminal event
 * (completed / cancelled / failed). Recovery appends a terminal
 * `cases.run.failed.v1` with errorCode `orphan-recovered`, reusing the lane's
 * own policyVersion, and reuses appendExpected for optimistic concurrency.
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import {
  ORPHAN_RECOVERED_ERROR_CODE,
  recoverOrphanedRuns
} from "../../src/slices/run/index.js";
import {
  FixedClock,
  SequentialIdGenerator
} from "../../src/slices/foundation/ports/supporting.js";
import type { DomainEventInput } from "@cases/event-journal";

const POLICY = "cases.dev/v1@1.0.0";

function deps(journal: InMemoryJournal) {
  return { journal, clock: new FixedClock(), ids: new SequentialIdGenerator() };
}

async function append(
  journal: InMemoryJournal,
  runId: string,
  type: DomainEventInput["type"]
): Promise<void> {
  await journal.append({
    id: `evt-${runId}-${type}`,
    time: new Date().toISOString(),
    type,
    subject: runId,
    dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
    correlationId: runId,
    runId,
    policyVersion: POLICY,
    data: {}
  });
}

async function makeOrphan(journal: InMemoryJournal, runId: string): Promise<void> {
  // requested → admitted → started: a live run that died before any terminal.
  await append(journal, runId, "cases.run.requested.v1");
  await append(journal, runId, "cases.run.admitted.v1");
  await append(journal, runId, "cases.run.started.v1");
}

async function makeCompleted(journal: InMemoryJournal, runId: string): Promise<void> {
  await append(journal, runId, "cases.run.requested.v1");
  await append(journal, runId, "cases.run.admitted.v1");
  await append(journal, runId, "cases.run.started.v1");
  await append(journal, runId, "cases.run.completed.v1");
}

describe("recoverOrphanedRuns", () => {
  it("recovers a non-terminal lane by appending a terminal failed event", async () => {
    const journal = new InMemoryJournal();
    await makeOrphan(journal, "run-1");

    const results = await recoverOrphanedRuns(deps(journal));

    expect(results).toEqual([
      { runId: "run-1", recovered: true }
    ]);
    const lane = await journal.read("run-1");
    expect(lane.map((e) => e.type)).toEqual([
      "cases.run.requested.v1",
      "cases.run.admitted.v1",
      "cases.run.started.v1",
      "cases.run.failed.v1"
    ]);
    const terminal = lane[3];
    expect(terminal?.type).toBe("cases.run.failed.v1");
    expect(terminal?.data).toMatchObject({
      terminalReason: "failed",
      errorCode: ORPHAN_RECOVERED_ERROR_CODE
    });
    // Reuses the lane's own policy version.
    expect(terminal?.policyVersion).toBe(POLICY);
    // Subject/correlation point at the run.
    expect(terminal?.subject).toBe("run-1");
    expect(terminal?.correlationId).toBe("run-1");
  });

  it("leaves an already-terminal lane untouched", async () => {
    const journal = new InMemoryJournal();
    await makeCompleted(journal, "run-1");

    const results = await recoverOrphanedRuns(deps(journal));

    expect(results).toEqual([
      { runId: "run-1", recovered: false, skipReason: "already-terminal" }
    ]);
    // Lane length unchanged — no second terminal appended.
    expect((await journal.read("run-1")).length).toBe(4);
  });

  it("leaves a cancelled lane untouched (terminal, not just completed)", async () => {
    const journal = new InMemoryJournal();
    await append(journal, "run-1", "cases.run.requested.v1");
    await append(journal, "run-1", "cases.run.admitted.v1");
    await append(journal, "run-1", "cases.run.cancellation-requested.v1");
    await append(journal, "run-1", "cases.run.cancelled.v1");

    const results = await recoverOrphanedRuns(deps(journal));

    expect(results).toEqual([
      { runId: "run-1", recovered: false, skipReason: "already-terminal" }
    ]);
  });

  it("is idempotent: a second pass recovers nothing", async () => {
    const journal = new InMemoryJournal();
    await makeOrphan(journal, "run-1");

    await recoverOrphanedRuns(deps(journal));
    const second = await recoverOrphanedRuns(deps(journal));

    expect(second).toEqual([
      { runId: "run-1", recovered: false, skipReason: "already-terminal" }
    ]);
    expect((await journal.read("run-1")).length).toBe(4);
  });

  it("recovers each orphan independently and reports all results", async () => {
    const journal = new InMemoryJournal();
    await makeOrphan(journal, "run-a");
    await makeCompleted(journal, "run-b");
    await makeOrphan(journal, "run-c");

    const results = await recoverOrphanedRuns(deps(journal));

    expect(results).toEqual([
      { runId: "run-a", recovered: true },
      { runId: "run-b", recovered: false, skipReason: "already-terminal" },
      { runId: "run-c", recovered: true }
    ]);
    for (const id of ["run-a", "run-c"]) {
      const lane = await journal.read(id);
      expect(lane[lane.length - 1]?.type).toBe("cases.run.failed.v1");
    }
  });

  it("returns empty when the journal has no runs", async () => {
    const journal = new InMemoryJournal();
    expect(await recoverOrphanedRuns(deps(journal))).toEqual([]);
  });
});
