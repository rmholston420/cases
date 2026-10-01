/**
 * `pnpm db:recover` — journal integrity check & restore (Reliability 7,
 * ADR-0017).
 *
 * Usage:
 *   node --import tsx scripts/db-recover.ts --check [--db <path>]
 *   node --import tsx scripts/db-recover.ts --restore <backup.sqlite> [--db <path>]
 *
 *   --check    sweep every run's hash chain (SqliteEventJournal.verifyAllChains —
 *              the same convention the auditor uses, ADR-0015); exit 0 = all
 *              valid, 1 = at least one break, 2 = unreadable/usage.
 *   --restore  replace the journal with <backup.sqlite> AFTER the backup passes
 *              its own full-chain sweep — a corrupt backup is refused loudly.
 *              The pre-restore journal is moved aside as <db>.replaced, never
 *              deleted.
 *
 * Journal path: --db flag > CASES_DB_PATH env > <cwd>/var/data/cases-journal.sqlite.
 */
import { existsSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteEventJournal } from "@cases/event-journal";

export interface SweepOutcome {
  readonly runId: string;
  readonly ok: boolean;
  readonly error?: string;
}

/**
 * Integrity sweep: verifyChain for every run in the file, collecting per-run
 * failures instead of stopping at the first break. Reuses the journal's own
 * chain verifier so the hash convention stays a single source of truth.
 */
export function sweepJournal(file: string): SweepOutcome[] {
  const journal = new SqliteEventJournal({ file });
  try {
    return journal.verifyAllChains();
  } finally {
    void journal.close();
  }
}

// ---------------------------------------------------------------- CLI ----

function argValue(flags: string[], flag: string): string | undefined {
  const i = flags.indexOf(flag);
  return i >= 0 ? flags[i + 1] : undefined;
}

function main(args: string[]): void {
  const hasFlag = (flag: string): boolean => args.includes(flag);

  const dbPath = resolve(
    argValue(args, "--db") ??
      (process.env["CASES_DB_PATH"] ??
        `${process.cwd()}/var/data/cases-journal.sqlite`)
  );

  function die(message: string, code: number): never {
    console.error(`db-recover: ${message}`);
    process.exit(code);
  }

  function report(file: string): { bad: number; total: number } {
    let out: SweepOutcome[];
    try {
      out = sweepJournal(file);
    } catch (err) {
      die(`journal unreadable: ${err instanceof Error ? err.message : err}`, 2);
    }
    for (const r of out) {
      if (r.ok) console.log(`  ok    ${r.runId}`);
      else console.log(`  BREAK ${r.runId}: ${r.error}`);
    }
    const bad = out.filter((r) => !r.ok).length;
    return { bad, total: out.length };
  }

  if (hasFlag("--check") || args.length === 0) {
    if (!existsSync(dbPath)) {
      console.log(`db-recover: no journal at ${dbPath} — nothing to check.`);
      process.exit(0);
    }
    console.log(`db-recover: checking ${dbPath}`);
    const { bad, total } = report(dbPath);
    console.log(`db-recover: ${total} run(s), ${bad} chain break(s).`);
    process.exit(bad > 0 ? 1 : 0);
  }

  if (hasFlag("--restore")) {
    const backupPathRaw = argValue(args, "--restore");
    if (!backupPathRaw) die("--restore requires a backup file path", 2);
    const backupPath = resolve(backupPathRaw);
    if (!existsSync(backupPath)) die(`backup not found: ${backupPath}`, 2);
    if (!existsSync(dbPath)) die(`journal not found: ${dbPath}`, 2);

    console.log(`db-recover: verifying backup ${backupPath}`);
    const { bad, total } = report(backupPath);
    if (bad > 0) {
      die(`refusing to restore from a backup with ${bad} chain break(s)`, 1);
    }
    console.log(`db-recover: backup valid (${total} run(s)) — restoring`);

    // Take a consistent snapshot (WAL included) of the live journal, then
    // move the old file aside — never delete — and drop the backup in.
    const live = new SqliteEventJournal({ file: dbPath });
    live.backup(`${dbPath}.pre-restore`);
    void live.close();

    renameSync(dbPath, `${dbPath}.replaced`);
    renameSync(backupPath, dbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = dbPath + suffix;
      if (existsSync(sidecar)) renameSync(sidecar, `${dbPath}.replaced${suffix}`);
    }

    console.log(`db-recover: restored. previous journal kept at ${dbPath}.replaced`);
    process.exit(0);
  }

  die("expected --check or --restore <backup.sqlite> (see script header)", 2);
}

// Run the CLI only when executed directly (not when imported by tests).
const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main(process.argv.slice(2));
}
