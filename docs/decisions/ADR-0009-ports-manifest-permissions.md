# ADR-0009: Port manifest and runtime file permissions

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The specification requires stable free ports allocated from 8420 upward,
persisted to disk, with 8080/8090 permanently excluded. Runtime state lives
under `var/` and must never be committed. There is a tension: the port
_manifest_ is configuration that the spec says to persist, but it lives under
`var/`.

## Decision

- `scripts/allocate-ports.ts` scans loopback listeners, excludes 8080/8090
  permanently, probes candidates from 8420 upward with a real TCP bind test
  (not `ss` parsing alone — the bind test is authoritative), and writes
  `var/config/ports.json` validated against `var/config/ports.schema.json`
  (JSON Schema 2020-12).
- `var/config/` (port manifest, constitution data) is **git-tracked** — it
  is configuration, not runtime state. `var/state/` (SQLite, logs, scratch)
  is git-ignored with an explicit `!var/config/` un-ignore rule.
- File permissions: the allocator chmods `var/state` to `0700` and the
  SQLite file to `0600` on creation (single-user workstation, defense in
  depth against other local users).
- Bootstrap re-validates the manifest on every start: if a claimed port is
  no longer free, bootstrap fails fast with a problem-detail instead of
  binding a different port silently (stable ports are a spec invariant).

## Consequences

- `git status` stays clean across restarts; the manifest survives reboots.
- Port drift is an operator action (re-run the allocator), never silent.
