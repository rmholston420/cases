# ADR-0015: event-hash envelope excludes previousHash (SQLite journal fix)

## Status

Accepted (2026-10-01)

## Context

Every journaled event carries a `previous_hash` (the prior event's hash) and
an `event_hash`. The integrity contract lives in
`packages/event-journal/src/hash-chain.ts`:

```ts
export function computeEventHash(
  previousHash: string,
  event: Record<string, unknown>,
): string {
  const { eventHash: _ignored, ...envelope } = event;
  return sha256Hex(canonicalJson({ previousHash, envelope }));
}
```

`previousHash` is a **sibling** of `envelope` in the hashed object — it is
deliberately *not* part of the envelope itself. The two consumers that
recompute the hash both honour this:

- **InMemory journal** (`buildStoredEvent`) constructs the envelope *without*
  `previousHash`, then calls `computeEventHash(previousHash, envelope)`.
- **The S3\* auditor** (`audit-service.ts` check 6) strips `previousHash` from
  each stored event before recomputing, so it verifies the same shape.

The **SQLite journal** (`packages/event-journal/src/sqlite.ts`) was the odd
one out. Its two envelope builders — `inputToEnvelope` (write path) and
`rowToEnvelope` (read/verify path) — both ran
`envelope["previousHash"] = previousHash` *before* returning, so the stored
`event_hash` was `sha256({previousHash, envelope⊇previousHash})`: the
hash input had `previousHash` nested *inside* the envelope as well as as a
sibling.

## Decision

Drop the `previousHash` injection from both SQLite builders so the hashed
envelope matches the InMemory journal and the auditor exactly:

- `inputToEnvelope(input, sequence)` no longer takes or injects
  `previousHash` (the call site already passes the outer `previousHash`
  straight into `computeEventHash`, so the parameter was redundant).
- `rowToEnvelope` no longer injects `previousHash` from the row.
- `verifyChain` (the journal's own replay) now recomputes with the same
  convention as the write path and the auditor.

`previousHash` remains a first-class column and a sibling of the hashed
envelope — only its (wrong) duplication *inside* the envelope is removed.

## Consequences

- **The bug was a silent P0 on the live (SQLite-backed) stack.** Every clean
  run produced a spurious critical `hash-chain-break` finding ("event 2:
  previousHash does not match prior event hash") → audit `failed` → false
  algedonic signal → false readiness degradation. It was invisible to the
  integration suite because those tests run the InMemory journal, which was
  always correct. The live smoke against a real run on `:8420` is what
  surfaced it.
- **`verifyChain` shared the same injected-prev bug**, so it was
  self-consistent with the broken write and never flagged the mismatch on its
  own — it only validates internal consistency, not auditor agreement.
- **No stored-hash migration is required in-tree:** `var/data/` is gitignored
  and the dev DB is disposable; any pre-fix rows carry hashes under the old
  convention and would now fail a replay, so a live DB from before this fix
  should be recreated (delete `var/data/cases-journal.sqlite*`) on upgrade.
- **Regression test added:**
  `packages/event-journal/tests/integration/hash-convention.test.ts` writes
  a multi-event run through the *SQLite* journal and asserts (a) the auditor's
  exact recomputation validates the chain, and (b) `verifyChain` passes on its
  own writes — locking the three implementations to one convention.
