/**
 * G3a: online backup via VACUUM INTO (Reliability 7, ADR-0017).
 *
 * A backup must be a point-in-time snapshot that opens STANDALONE: after the
 * source is closed, the backup file serves the same lane and its hash chain
 * still validates. The target must not exist — overwriting a live journal or
 * an older backup must be loud, not silent.
 */
import { mkdtempSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteEventJournal } from "../../src/sqlite.js";
import type { DomainEventInput } from "../../src/envelope.js";
import { describe, expect, it } from "vitest";

const POLICY = "cases.dev/v1@1.0.0";

function appendRunEvent(
  journal: SqliteEventJournal,
  runId: string,
  type: DomainEventInput["type"]
): Promise<unknown> {
  return journal.append({
    id: `evt-${runId}-${type}`,
    time: "2026-10-01T00:00:00.000Z",
    type,
    subject: runId,
    dataschema:
      "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
    correlationId: runId,
    runId,
    policyVersion: POLICY,
    data: {}
  });
}

describe("SqliteEventJournal.backup (VACUUM INTO)", () => {
  it("produces a standalone copy: same lane, chain still validates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-backup-"));
    const srcFile = join(dir, "journal.sqlite");
    const backupFile = join(dir, "journal.backup.sqlite");
    const runId = "aaaa1111-0000-4333-8444-backuptest01";

    const source = new SqliteEventJournal({ file: srcFile });
    await appendRunEvent(source, runId, "cases.run.requested.v1");
    await appendRunEvent(source, runId, "cases.run.admitted.v1");
    await appendRunEvent(source, runId, "cases.run.completed.v1");

    // Online: source stays open while the backup is taken.
    source.backup(backupFile);
    expect(existsSync(backupFile)).toBe(true);

    // The source still accepts writes after the backup (it is a snapshot,
    // not a detach).
    await appendRunEvent(source, runId, "cases.run.started.v1");
    source.verifyChain(runId);
    await source.close();

    // Standalone: the backup opens WITHOUT the source and serves the
    // lane exactly as it was at snapshot time (3 events, no 4th).
    const restored = new SqliteEventJournal({ file: backupFile });
    const lane = await restored.read(runId);
    expect(lane.map((e) => e.type)).toEqual([
      "cases.run.requested.v1",
      "cases.run.admitted.v1",
      "cases.run.completed.v1"
    ]);
    expect(restored.verifyChain(runId)).toBeTruthy();
    await restored.close();
  });

  it("refuses to overwrite an existing target", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cases-backup-"));
    const srcFile = join(dir, "journal.sqlite");
    const backupFile = join(dir, "journal.backup.sqlite");
    const runId = "bbbb2222-0000-4333-8444-backuptest02";

    const source = new SqliteEventJournal({ file: srcFile });
    await appendRunEvent(source, runId, "cases.run.requested.v1");
    source.backup(backupFile);
    // Second backup to the same path must throw, not clobber.
    expect(() => source.backup(backupFile)).toThrow();
    await source.close();
  });
});
