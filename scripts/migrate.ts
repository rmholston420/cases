/**
 * CASES database migration runner (spec §SQLite design: "explicit migrations"
 * with `schema_migrations (version, name, checksum, applied_at)`; Slice 0
 * acceptance: "Migrations create a fresh database").
 *
 * The journal adapter applies its idempotent CORE_SCHEMA on open. This script
 * is the OPERATIONAL bookkeeping layer the spec mandates on top:
 *  1. Opens the journal database (which applies CORE_SCHEMA idempotently).
 *  2. Creates the `schema_migrations` table (itself idempotent).
 *  3. Computes a stable checksum over the canonical schema DDL and records
 *     (version, name, checksum, applied_at) — a no-op when already applied
 *     with the same checksum, a hard error when a mismatch is found (drift).
 *  4. Reports the migration state (what the /readyz "migrations" probe and
 *     the GUI migration-state line surface).
 *
 * Usage:
 *   pnpm migrate            # apply migrations to the configured database
 *   pnpm migrate --check    # verify state only; non-zero on missing/drifted
 *   pnpm migrate --json     # machine-readable report on stdout
 *
 * The database path follows the same configuration the control plane uses
 * (config.dataDir, default var/data → var/data/cases-journal.sqlite).
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { CORE_SCHEMA } from "@cases/event-journal";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

/** Migration identity for the Slice 1 core schema (never changes; bump to add). */
const MIGRATION = { version: 1, name: "0001-core-schema" } as const;

function normalizeSchemaForChecksum(ddl: string): string {
  // Canonical form: collapse whitespace runs, drop the trailing comment
  // marker — the checksum must be stable across trivial reformatting while
  // still catching any real DDL change.
  return ddl.replace(/\s+/g, " ").trim();
}

function schemaChecksum(ddl: string): string {
  return createHash("sha256").update(normalizeSchemaForChecksum(ddl)).digest("hex");
}

function resolveDatabaseFile(): string {
  // The control plane uses config.dataDir (default "var/data"). The config
  // package is a driving-side concern; the operational script reads the
  // environment override the same way (CASES_DATA_DIR) and falls back to
  // the documented default.
  const dataDir = process.env["CASES_DATA_DIR"] ?? "var/data";
  return resolve(repoRoot, dataDir, "cases-journal.sqlite");
}

export interface MigrationReport {
  readonly database: string;
  readonly applied: boolean;
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly recordedChecksum: string | null;
  readonly appliedAt: string | null;
  readonly drift: boolean;
}

export function applyMigrations(
  dbFile: string,
  now: () => string = () => new Date().toISOString()
): MigrationReport {
  const expected = schemaChecksum(CORE_SCHEMA);
  const dir = dirname(dbFile);
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dbFile);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA synchronous = NORMAL;");

    // The core schema — idempotent (CREATE TABLE IF NOT EXISTS …).
    db.exec(CORE_SCHEMA);

    // The bookkeeping table (spec §SQLite design).
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
          version             INTEGER PRIMARY KEY,
          name                TEXT NOT NULL,
          checksum            TEXT NOT NULL,
          applied_at          TEXT NOT NULL
      );
    `);

    const existing = db
      .prepare("SELECT checksum, applied_at FROM schema_migrations WHERE version = ?")
      .get(MIGRATION.version) as { checksum: string; applied_at: string } | undefined;

    if (existing === undefined) {
      db.prepare(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)"
      ).run(MIGRATION.version, MIGRATION.name, expected, now());
      return {
        database: dbFile,
        applied: true,
        version: MIGRATION.version,
        name: MIGRATION.name,
        checksum: expected,
        recordedChecksum: null,
        appliedAt: null,
        drift: false
      };
    }

    const drift = existing.checksum !== expected;
    if (drift) {
      throw new Error(
        `schema drift: recorded checksum for v${MIGRATION.version} (${existing.checksum.slice(0, 12)}…) ` +
          `does not match the canonical schema (${expected.slice(0, 12)}…). ` +
          "Restore from backup (`pnpm db:recover`) or start a fresh database; " +
          "CASES never auto-migrates a drifted schema."
      );
    }

    return {
      database: dbFile,
      applied: true,
      version: MIGRATION.version,
      name: MIGRATION.name,
      checksum: expected,
      recordedChecksum: existing.checksum,
      appliedAt: existing.applied_at,
      drift: false
    };
  } finally {
    db.close();
  }
}

/**
 * Read-only verification (used by `--check` and the /readyz migration probe).
 * Never creates or mutates the database: opens it read-only and inspects the
 * `schema_migrations` record. `applied` is true only when a matching record
 * exists; `drift` is true when a record exists but its checksum differs.
 */
export function verifyMigrations(dbFile: string): MigrationReport {
  const expected = schemaChecksum(CORE_SCHEMA);
  const base: MigrationReport = {
    database: dbFile,
    applied: false,
    version: MIGRATION.version,
    name: MIGRATION.name,
    checksum: expected,
    recordedChecksum: null,
    appliedAt: null,
    drift: false
  };
  if (!existsSync(dbFile)) return base;

  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const hasTable =
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
        )
        .get() !== undefined;
    if (!hasTable) return base;

    const row = db
      .prepare("SELECT checksum, applied_at FROM schema_migrations WHERE version = ?")
      .get(MIGRATION.version) as { checksum: string; applied_at: string } | undefined;
    if (row === undefined) return base;

    const drift = row.checksum !== expected;
    return {
      ...base,
      applied: !drift,
      recordedChecksum: row.checksum,
      appliedAt: row.applied_at,
      drift
    };
  } finally {
    db.close();
  }
}

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has("--check");
  const asJson = args.has("--json");

  const dbFile = resolveDatabaseFile();

  // `--check` is a pure read (verify state, exit non-zero on missing/drift).
  // It must never create or write the database.
  if (checkOnly) {
    const report = verifyMigrations(dbFile);
    const state = report.drift
      ? "drifted"
      : report.applied
        ? "ok (all migrations applied)"
        : "not migrated";
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`CASES migrate --check: ${state}`);
      console.log(`  database:  ${report.database}`);
      console.log(`  v${report.version}  ${report.name}`);
      console.log(`  checksum:  ${report.checksum.slice(0, 16)}…`);
      if (report.recordedChecksum !== null)
        console.log(`  recorded:  ${report.recordedChecksum.slice(0, 16)}…`);
      if (report.appliedAt !== null) console.log(`  applied_at: ${report.appliedAt}`);
    }
    return report.applied && !report.drift ? 0 : 1;
  }

  if (!existsSync(dbFile)) {
    console.error(`No database at ${dbFile} — creating and migrating.`);
  }
  const report = applyMigrations(dbFile);

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`CASES migrate: migrated`);
    console.log(`  database:  ${report.database}`);
    console.log(`  v${report.version}  ${report.name}`);
    console.log(`  checksum:  ${report.checksum.slice(0, 16)}…`);
    if (report.appliedAt !== null) console.log(`  applied_at: ${report.appliedAt}`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
