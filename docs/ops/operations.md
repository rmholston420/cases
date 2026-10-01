# CASES Control Plane — Operations

Operational runbook for the CASES modular-monolith control plane
(`apps/control-plane`), focused on the durable event journal: **backup**,
**integrity recovery**, and **restart / projection behaviour**.

Companion decision record: [ADR-0017](../decisions/ADR-0017-journal-backup-recovery-projection-rebuild.md).

---

## 0. Setup (first run)

Prerequisites (pinned in `package.json` `engines`):

- **Node.js** `>=24.21.0 <25` (the journal uses the `node:sqlite` builtin — no
  native build step).
- **pnpm** `>=12.8.1` (the repo pins `packageManager: pnpm@12.8.1`).

```sh
# 1. Install (resolves the committed lockfile exactly — no drift):
pnpm install

# 2. Verify the environment (checks Node/pnpm versions + required env):
pnpm verify:env

# 3. Start the dev server (control plane :8420 + web :8421, both from source):
pnpm dev
```

The app is a **source-consumed modular monolith** (ADR-0029): there is no
`dist/` build step to run first — `pnpm dev` / `pnpm start` run the TypeScript
directly via `node --import tsx`. The two-app `pnpm build` exists for the gate
and CI, not for local dev.

### Default ports and endpoints

| What              | Default                         | Override                          |
| ----------------- | ------------------------------- | --------------------------------- |
| Control plane API | `http://127.0.0.1:8420`         | `CASES_BASE_URL` (smoke) / config |
| Web GUI (Vite)    | `http://127.0.0.1:8421`         | config                            |
| LLM inference     | `http://127.0.0.1:8090`         | config / `CASES_LLM_BASE_URL`     |
| Journal file      | `var/data/cases-journal.sqlite` | `CASES_DB_PATH`                   |

For the control plane to serve runs, the configured LLM endpoint must be up
(default `:8090`, a llama.cpp server). Health is polled by the GUI header and by
`pnpm smoke:live` (`http://127.0.0.1:8420` → `{"status":"ok"}`).

### Verifying a good start

```sh
curl -s http://127.0.0.1:8420/health      # → {"status":"ok"}
pnpm smoke:live                            # full vertical-slice live proof (see live-smoke-report.md)
```

The `start.ts` boot log reports orphan recovery and projection rebuild
(§3) — on a first run both report zero, which is correct.

---

## The journal is the system of record

Every run's full event lane — and the audit chain built over it — lives in a
single SQLite file. The live API read model (the GUI's run list, per-run detail,
SSE replay) is an **in-memory projection** of that file, rebuilt on boot. Two
consequences shape everything below:

- The file is the only thing that must be backed up and protected. Everything
  else can be rebuilt from it.
- After a restart, the projection is repopulated from the file, so durable
  history is served automatically (no manual step required).

### Journal file location

The path is configured (`journal.file`) and overridable via `CASES_DB_PATH`.
In development the default file is `var/data/cases-journal.sqlite` (gitignored).
Always operate on the path your deployment actually uses — it is whatever
`journal.file` resolves to (or `$CASES_DB_PATH` when set):

```sh
echo "LIVE=${CASES_DB_PATH:-var/data/cases-journal.sqlite}"
```

---

## 1. Backup

Take an online, consistent copy of the journal while the control plane is live:

```sh
# Via the journal API (used by the tests) — programmatic:
#   journal.backup(targetFile)   // VACUUM INTO
```

`backup()` uses SQLite's `VACUUM INTO`, which emits a **standalone,
self-consistent** database file — valid even while the source is open and in
WAL mode. The copy is a full independent journal (schema + all event rows +
run rows), not a live pointer, so it is safe to ship off-box.

### Recommended cadence

Because the file _is_ the history, back it up on every meaningful boundary —
at minimum **before a deploy / restart** and **on a schedule** (hourly or per
release). Keep the last N good copies; they are your restore points.

```sh
# Operator pattern (substitute your real paths):
LIVE="$(dirname "$CASES_DB_PATH")/cases-journal.sqlite"
STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$CASES_BACKUP_DIR"
node --import tsx -e "
  import { SqliteEventJournal } from '@cases/event-journal';
  const j = new SqliteEventJournal({ file: process.env['CASES_DB_PATH'] });
  await j.backup(process.env['CASES_BACKUP_DIR'] + '/' + process.env['STAMP'] + '-cases-journal.sqlite');
  await j.close();
"
```

> `VACUUM INTO` is cheap for a single-writer journal of this size; it does not
> block the writer for a meaningful window.

---

## 2. Integrity check and recovery

The journal's hash chain (one chain per run, ADR-0015 convention) is the
integrity guarantee. Sweep every chain with the recovery tool:

```sh
# Check every run's chain (read-only; does not disturb a live plane):
pnpm db:recover --check --db "$LIVE"
```

- **All clean** → exit 0, prints `OK: all N run chain(s) verify`.
- **Any broken** → exit non-zero, lists each failing run with its error.

`db:recover` opens the file on a **separate read-only connection**, so it is
safe to run against a live journal. It reuses
`SqliteEventJournal.verifyAllChains()` — the _same_ per-run verification the
live auditor uses — so there is one definition of "integrity".

### Restoring from a good backup

If `--check` reports a broken journal, replace the live file with the last good
copy you took:

```sh
# Stop the control plane first (one instance owns the file):
pnpm db:recover --check --db "$LIVE"          # confirm the damage
# ... stop the plane ...
cp "$CASES_BACKUP_DIR/<good-stamp>-cases-journal.sqlite" "$LIVE"
pnpm db:recover --check --db "$LIVE"          # re-verify the restored file
# ... start the plane ...
```

> **Why stop first?** The recovery sweep is a read; but _replacing_ the file is
> a write and the running plane holds the old file open. Stop → copy → verify →
> start. There is no cross-process lock; one instance owns the lane.

### What "broken" means

A run's chain fails verification when any event's stored `eventHash` does not
match a recomputation from the envelope, or when an event's `previousHash` does
not link to its predecessor. This is how tampering, truncation, or a partially
written record surfaces. The auditor raises the corresponding algedonic
signal for a _live_ chain; `db:recover` is the **operator-facing** version.

---

## 3. Restart and projection rebuild

You do **not** need to do anything manually to restore run history after a
restart. On boot, the composition root:

1. Opens the journal (WAL, `foreign_keys` on, the schema applied idempotently).
2. Runs **orphan recovery** (ADR-0016): any lane with no terminal event is
   closed with a terminal `cases.run.failed.v1` (`errorCode: "orphan-recovered"`),
   so the journal is guaranteed fully-terminal.
3. Runs **projection rebuild** (ADR-0017): the orchestrator's read model is
   repopulated from the journal — one `RunRecord` per non-rejected run, with
   status/terminalReason replayed and the mandate (model, policy version) read
   from the `requested` event.

`start.ts` logs both, mirroring each other:

```
CASES orphan recovery: closed 1 non-terminal run lane(s): <runId>
CASES projection rebuild: restored 3 run read model(s) from the durable journal
```

### Known durable-projection limit

`threadId` is **not journaled** (it exists only in the in-memory aggregate), so
a rebuilt run record carries `threadId: null`. The GUI renders it as absent
rather than fabricating a value. Every other field of the run record is fully
recovered. (Making `threadId` durable would be a follow-up ADR that journals it
on the `requested` event.)

### Rejected runs

A run denied at admission never receives a `cases.run.requested.v1` event, so it
has no mandate and is **not** projected into the read model — consistent with
the live path, which also never created a `RunRecord` for it. It is fully
present in the journal and the audit chain.

---

## Quick reference

| Task                              | Command / API                                                |
| --------------------------------- | ------------------------------------------------------------ |
| Online backup                     | `journal.backup(target)` → `VACUUM INTO`; see §1             |
| Check journal integrity           | `pnpm db:recover --check --db <file>`                        |
| Restore from backup               | stop plane → `cp <good> <live>` → `--check` → start (see §2) |
| Restore run history after restart | automatic — projection rebuild at boot (see §3)              |

### Troubleshooting

| Symptom                                                       | Likely cause                                                             | Action                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `GET /runs` is empty right after restart                      | projection rebuild found no non-rejected runs (or journal path is wrong) | confirm the journal path; check the boot log for the `projection rebuild: restored N` line |
| `db:recover --check` lists a broken run                       | tamper / truncation / partial write                                      | restore from the last good backup (§2)                                                     |
| A run shows as `failed` with `orphan-recovered` after a crash | the plane died mid-run (ADR-0016)                                        | expected — the lane was closed so it is not phantom; see §3                                |
| `readEvents` 404 for a restored id                            | the id is not in the journal (rejected run, or wrong id)                 | rejected runs are not projected (§3); verify the id against the journal                    |
