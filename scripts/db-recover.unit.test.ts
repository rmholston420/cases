/**
 * G3b: scripts/db-recover sweep — unit tests for sweepJournal().
 *
 * The sweep must accept a fully-valid journal and DETECT a tampered one
 * (envelope edited on disk → event_hash mismatch), reporting the offending
 * run with a message — the exact failure mode the auditor's hash-chain check
 * exists for, run across the WHOLE file.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteEventJournal } from "@cases/event-journal";
import type { DomainEventInput } from "@cases/event-journal";
import { describe, expect, it } from "vitest";
import { sweepJournal } from "./db-recover.js";

const POLICY = "cases.dev/v1@1.0.0";

function makeJournal(file: string): SqliteEventJournal {
  return new SqliteEventJournal({ file });
}

async function appendRunEvent(
  journal: SqliteEventJournal,
  runId: string,
  type: DomainEventInput["type"],
  data: Record<string, unknown> = {}
): Promise<void> {
  await journal.append({
    id: `evt-${runId}-${type}`,
    time: "2026-10-01T00:00:00.000Z",
    type,
    subject: runId,
    dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
    correlationId: runId,
    runId,
    policyVersion: POLICY,
    data
  });
}

describe("sweepJournal (db-recover)", () => {
  it("reports every run ok on a fully valid journal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-sweep-"));
    const file = join(dir, "journal.sqlite");
    const journal = makeJournal(file);
    await appendRunEvent(journal, "run-good-1", "cases.run.requested.v1");
    await appendRunEvent(journal, "run-good-1", "cases.run.completed.v1");
    await appendRunEvent(journal, "run-good-2", "cases.run.requested.v1");
    await appendRunEvent(journal, "run-good-2", "cases.run.failed.v1", {
      terminalReason: "failed",
      errorCode: "x"
    });
    await journal.close();

    const out = sweepJournal(file);
    expect(out).toEqual([
      { runId: "run-good-1", ok: true },
      { runId: "run-good-2", ok: true }
    ]);
  });

  it("flags a tampered run with a chain-break message and keeps the good run", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-sweep-"));
    const file = join(dir, "journal.sqlite");
    const journal = makeJournal(file);
    await appendRunEvent(journal, "run-tampered", "cases.run.requested.v1");
    await appendRunEvent(journal, "run-tampered", "cases.run.started.v1");
    await appendRunEvent(journal, "run-good", "cases.run.requested.v1");
    await appendRunEvent(journal, "run-good", "cases.run.completed.v1");
    await journal.close();

    // Tamper on disk: edit the stored envelope without re-hashing.
    const raw = new DatabaseSync(file);
    raw
      .prepare(
        "UPDATE events SET data_json = ? WHERE run_id = ? AND event_type = 'cases.run.requested.v1'"
      )
      .run(JSON.stringify({ __tampered: true }), "run-tampered");
    raw.close();

    const out = sweepJournal(file);
    const byRun = new Map(out.map((r) => [r.runId, r]));
    expect(byRun.get("run-good")?.ok).toBe(true);
    const bad = byRun.get("run-tampered");
    expect(bad?.ok).toBe(false);
    expect(bad?.error).toMatch(/hash chain broken/);
  });

  it("returns an empty list for a journal with no events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-sweep-"));
    const file = join(dir, "empty.sqlite");
    const journal = makeJournal(file);
    await journal.close();
    expect(sweepJournal(file)).toEqual([]);
  });

  it("throws on a corrupt (non-SQLite) file", () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-sweep-"));
    const file = join(dir, "corrupt.sqlite");
    // Garbage bytes are not a valid SQLite database.
    writeFileSync(file, "this is not a sqlite database at all");
    expect(() => sweepJournal(file)).toThrow();
  });
});
