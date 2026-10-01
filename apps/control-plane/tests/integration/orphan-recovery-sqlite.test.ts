/**
 * G2c: orphan-run recovery against the REAL SQLite journal — the restart
 * scenario (Reliability 6, ADR-0016).
 *
 * Sequence:
 *   1. open a journal file, write a run lane that dies mid-flight
 *      (requested → admitted → started, no terminal event);
 *   2. close the journal (process death);
 *   3. reopen the same file (restart) and run recoverOrphanedRuns;
 *   4. assert the lane now ends at cases.run.failed.v1
 *      (errorCode orphan-recovered) AND the extended chain still validates
 *      under both the journal's own replay (verifyChain) and the auditor's
 *      exact recomputation — the recovered event must be a legitimate chain
 *      member, not a break.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeEventHash,
  GENESIS_HASH,
  SqliteEventJournal
} from "@cases/event-journal";
import type { DomainEventInput, EventJournalPort } from "@cases/event-journal";
import { describe, expect, it } from "vitest";
import {
  ORPHAN_RECOVERED_ERROR_CODE,
  recoverOrphanedRuns
} from "../../src/slices/run/index.js";
import {
  FixedClock,
  SequentialIdGenerator
} from "../../src/slices/foundation/ports/supporting.js";

const POLICY = "cases.dev/v1@1.0.0";

function makeJournal(file: string): SqliteEventJournal {
  return new SqliteEventJournal({ file });
}

async function appendRunEvent(
  journal: EventJournalPort,
  runId: string,
  type: DomainEventInput["type"],
  data: Record<string, unknown>
): Promise<void> {
  let n = 0;
  // Deterministic per-lane ids: idgen would collide across test cases.
  const stamp = () => `${runId}-${type}-${n++}`;
  await journal.append({
    id: `evt-${stamp()}`,
    time: "2026-10-01T00:00:00.000Z",
    type,
    subject: runId,
    dataschema:
      "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
    correlationId: runId,
    runId,
    policyVersion: POLICY,
    data
  });
}

async function writeOrphanLane(journal: EventJournalPort, runId: string): Promise<void> {
  await appendRunEvent(journal, runId, "cases.run.requested.v1", {});
  await appendRunEvent(journal, runId, "cases.run.admitted.v1", {
    admissionDecision: { status: "admitted" }
  });
  await appendRunEvent(journal, runId, "cases.run.started.v1", {
    leaseId: "lease-1",
    model: "qwen3.8-27b-code"
  });
}

describe("orphan recovery on a real SQLite journal (restart)", () => {
  it("closes a non-terminal lane after reopen and the chain still validates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-orphan-"));
    const file = join(dir, "journal.sqlite");
    const runId = "11111111-2222-4333-8444-555566667777";

    // --- first life: lane dies mid-flight -------------------------------
    {
      const journal = makeJournal(file);
      await writeOrphanLane(journal, runId);
      await journal.close();
    }

    // --- restart: recovery sweep ---------------------------------------
    {
      const journal = makeJournal(file);
      const deps = { journal, clock: new FixedClock(), ids: new SequentialIdGenerator() };
      const results = await recoverOrphanedRuns(deps);
      expect(results).toEqual([{ runId, recovered: true }]);

      const lane = await journal.read(runId);
      expect(lane.map((e) => e.type)).toEqual([
        "cases.run.requested.v1",
        "cases.run.admitted.v1",
        "cases.run.started.v1",
        "cases.run.failed.v1"
      ]);
      const terminal = lane[lane.length - 1];
      expect(terminal?.data).toMatchObject({
        terminalReason: "failed",
        errorCode: ORPHAN_RECOVERED_ERROR_CODE
      });
      expect(terminal?.policyVersion).toBe(POLICY);

      // The recovered event is a legitimate chain member: the journal's own
      // integrity replay must accept the extended lane.
      expect(
        () => (journal as unknown as { verifyChain(r: string): string }).verifyChain(runId)
      ).not.toThrow();

      // …and the auditor's exact recomputation (the convention that caught
      // ADR-0015) must validate every event including the recovered one.
      let previousHash = GENESIS_HASH;
      for (const event of lane) {
        const { previousHash: _p, eventHash: _h, ...envelope } = event;
        expect(computeEventHash(previousHash, envelope)).toBe(event.eventHash);
        expect(event.previousHash).toBe(previousHash);
        previousHash = event.eventHash;
      }
      await journal.close();
    }

    // --- second restart: idempotent, nothing left to recover ------------
    {
      const journal = makeJournal(file);
      const deps = { journal, clock: new FixedClock(), ids: new SequentialIdGenerator() };
      const results = await recoverOrphanedRuns(deps);
      expect(results).toEqual([
        { runId, recovered: false, skipReason: "already-terminal" }
      ]);
      expect((await journal.read(runId)).length).toBe(4);
      await journal.close();
    }
  });
});
