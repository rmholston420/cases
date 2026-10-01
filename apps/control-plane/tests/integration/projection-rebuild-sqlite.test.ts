/**
 * G3c: journal → run read-model projection against the REAL SQLite journal —
 * the restart scenario (Reliability 7, ADR-0017).
 *
 * Sequence:
 *   1. open a journal file, write two finished run lanes with distinct
 *      requestedAt (one completed, one orphan-recovered failed);
 *   2. close the journal (process death — the in-memory run map is gone);
 *   3. reopen the same file (restart) and rebuildProjections;
 *   4. assert one RunRecord per non-rejected run, most-recent-first, with
 *      status/terminalReason replayed, model/policyVersion from the mandate,
 *      requestedAt from the requested envelope, and threadId/queuePosition
 *      null (neither is journaled).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventJournal } from "@cases/event-journal";
import type { DomainEventInput, EventJournalPort } from "@cases/event-journal";
import { describe, expect, it } from "vitest";
import { rebuildProjections, type RunRecord } from "../../src/slices/run/index.js";

const POLICY = "cases.dev/v1@1.0.0";
const CONSTITUTION_VERSION = "1.0.0";
const CONSTITUTION_DIGEST = `sha256:${"ab".repeat(32)}`;

async function appendRunEvent(
  journal: EventJournalPort,
  runId: string,
  type: DomainEventInput["type"],
  time: string,
  data: Record<string, unknown>
): Promise<void> {
  await journal.append({
    id: `evt-${runId}-${type}`,
    time,
    type,
    subject: runId,
    dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
    correlationId: runId,
    runId,
    policyVersion: POLICY,
    data
  });
}

/** A completed run: requested → admitted → started → completed. */
async function writeCompletedLane(
  journal: EventJournalPort,
  runId: string,
  requestedAt: string
): Promise<void> {
  const model = "qwen3.8-27b-code";
  await appendRunEvent(journal, runId, "cases.run.requested.v1", requestedAt, {
    mandate: {
      userPrompt: "do the thing",
      model,
      budget: {
        maxWallTimeMs: 600000,
        maxInputTokens: 32768,
        maxOutputTokens: 4096,
        maxRetries: 0
      },
      policyVersion: POLICY,
      requestedCapabilities: ["model.chat"],
      temperature: 0.2,
      constitutionVersion: CONSTITUTION_VERSION,
      constitutionDigest: CONSTITUTION_DIGEST
    }
  });
  await appendRunEvent(journal, runId, "cases.run.admitted.v1", requestedAt, {
    admissionDecision: { status: "admitted" }
  });
  await appendRunEvent(journal, runId, "cases.run.started.v1", requestedAt, {
    leaseId: `lease-${runId}`,
    model
  });
  await appendRunEvent(journal, runId, "cases.run.completed.v1", requestedAt, {
    terminalReason: "completed"
  });
}

/** An orphan-recovered run: requested → admitted → started → failed. */
async function writeFailedLane(
  journal: EventJournalPort,
  runId: string,
  requestedAt: string
): Promise<void> {
  const model = "qwen3.8-27b-code";
  await appendRunEvent(journal, runId, "cases.run.requested.v1", requestedAt, {
    mandate: {
      userPrompt: "do the other thing",
      model,
      budget: {
        maxWallTimeMs: 600000,
        maxInputTokens: 32768,
        maxOutputTokens: 4096,
        maxRetries: 0
      },
      policyVersion: POLICY,
      requestedCapabilities: ["model.chat"],
      temperature: 0.2,
      constitutionVersion: CONSTITUTION_VERSION,
      constitutionDigest: CONSTITUTION_DIGEST
    }
  });
  await appendRunEvent(journal, runId, "cases.run.admitted.v1", requestedAt, {
    admissionDecision: { status: "admitted" }
  });
  await appendRunEvent(journal, runId, "cases.run.started.v1", requestedAt, {
    leaseId: `lease-${runId}`,
    model
  });
  await appendRunEvent(journal, runId, "cases.run.failed.v1", requestedAt, {
    terminalReason: "failed",
    errorCode: "orphan-recovered"
  });
}

describe("projection rebuild on a real SQLite journal (restart)", () => {
  it("rebuilds both runs after reopen, ordered most-recent-first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-proj-"));
    const file = join(dir, "journal.sqlite");
    const older = "aaaaaaaa-1111-4222-8333-444455556666";
    const newer = "bbbbbbbb-1111-4222-8333-444455556666";
    const olderAt = "2026-10-01T08:00:00.000Z";
    const newerAt = "2026-10-01T14:00:00.000Z";

    // --- first life: two finished lanes, then death ---------------------
    {
      const journal = new SqliteEventJournal({ file });
      // Write the NEWER lane first to prove ordering is by requestedAt,
      // not by insertion order.
      await writeCompletedLane(journal, newer, newerAt);
      await writeFailedLane(journal, older, olderAt);
      await journal.close();
    }

    // --- restart: rebuild from the reopened file ------------------------
    {
      const journal = new SqliteEventJournal({ file });
      const records: RunRecord[] = await rebuildProjections(journal);
      await journal.close();

      expect(records.map((r) => r.id)).toEqual([newer, older]);

      const [newRecord, oldRecord] = records;
      expect(newRecord).toEqual({
        id: newer,
        threadId: null,
        status: "completed",
        model: "qwen3.8-27b-code",
        policyVersion: POLICY,
        requestedAt: newerAt,
        terminalReason: "completed",
        queuePosition: null,
        constitutionVersion: CONSTITUTION_VERSION,
        constitutionDigest: CONSTITUTION_DIGEST
      });
      expect(oldRecord).toMatchObject({
        id: older,
        threadId: null,
        status: "failed",
        model: "qwen3.8-27b-code",
        policyVersion: POLICY,
        requestedAt: olderAt,
        terminalReason: "failed",
        queuePosition: null
      });
    }
  });

  it("is stable across repeated rebuilds of the same file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-proj-"));
    const file = join(dir, "journal.sqlite");
    const runId = "cccccccc-1111-4222-8333-444455556666";

    const j1 = new SqliteEventJournal({ file });
    await writeCompletedLane(j1, runId, "2026-10-01T09:00:00.000Z");
    await j1.close();

    const j2 = new SqliteEventJournal({ file });
    const first = await rebuildProjections(j2);
    const second = await rebuildProjections(j2);
    await j2.close();

    expect(second).toEqual(first);
    expect(first).toHaveLength(1);
    expect(first[0]?.id).toBe(runId);
  });
});
