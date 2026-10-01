/**
 * Cross-adapter regression: the SQLite journal must produce events that the
 * S3* auditor's hash-chain check (check 6) recomputes cleanly.
 *
 * History: the SQLite builders used to inject `previousHash` INSIDE the
 * hashed envelope while the auditor (and the InMemory journal) hash the
 * envelope with `previousHash` as a SIBLING. The two conventions disagreed,
 * so every run on the SQLite-backed live stack audited as
 * `hash-chain-break` (critical) → false algedonic signal → false readiness
 * degradation. The InMemory-only integration suite could not see it.
 *
 * This test pins the shared convention: for both adapters, replaying the
 * chain exactly as the auditor does (previousHash link + recompute over
 * the envelope WITHOUT previousHash/eventHash) must validate every event.
 * Any future drift between an adapter and the auditor fails here.
 */
import { describe, expect, it } from "vitest";
import {
  GENESIS_HASH,
  InMemoryJournal,
  SqliteEventJournal,
  type DomainEventInput,
  type EventJournalPort
} from "@cases/event-journal";

function eventsFor(adapter: string): DomainEventInput<Record<string, unknown>>[] {
  return [
    {
      id: `evt-${adapter}-1`,
      time: "2026-10-01T00:00:01.000Z",
      type: "cases.run.requested.v1",
      subject: `run-${adapter}`,
      dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
      runId: `run-${adapter}`,
      correlationId: `run-${adapter}`,
      policyVersion: "cases.dev/v1@1.0.0",
      data: { mandate: { userPrompt: "hi" } }
    },
    {
      id: `evt-${adapter}-2`,
      time: "2026-10-01T00:00:02.000Z",
      type: "cases.run.started.v1",
      subject: `run-${adapter}`,
      dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runStarted",
      runId: `run-${adapter}`,
      correlationId: `run-${adapter}`,
      policyVersion: "cases.dev/v1@1.0.0",
      data: { model: "test-model" },
      causationId: `evt-${adapter}-1`
    }
  ];
}

/**
 * The auditor's exact recomputation (audit-service.ts checkHashChain):
 * previousHash must equal the prior event's hash; the event hash is
 * sha256 over {previousHash, envelope} where the envelope EXCLUDES
 * previousHash and eventHash.
 */
async function expectAuditorValidChain(
  journal: EventJournalPort,
  runId: string
): Promise<void> {
  // The auditor imports computeEventHash + GENESIS_HASH and runs exactly
  // this loop; import here so the test and the auditor share one source of
  // truth for the recomputation.
  const { computeEventHash } = await import("@cases/event-journal");
  const stored = (await journal.read(runId)).slice().sort((a, b) => a.sequence - b.sequence);
  let previous = GENESIS_HASH;
  for (const e of stored) {
    if (e.previousHash !== previous) {
      throw new Error(`sequence ${e.sequence}: previousHash link broken`);
    }
    const { previousHash: _p, eventHash: _h, ...envelope } = e;
    const recomputed = computeEventHash(previous, envelope as Record<string, unknown>);
    if (recomputed !== e.eventHash) {
      throw new Error(
        `sequence ${e.sequence}: event hash mismatch — the journal's write convention ` +
          `and the auditor's recomputation disagree (adapter: ${runId})`
      );
    }
    previous = e.eventHash;
  }
}

describe("journal hash convention ↔ auditor recomputation", () => {
  it("InMemoryJournal validates under the auditor's replay", async () => {
    const journal = new InMemoryJournal();
    const runId = "run-inmemory";
    for (const input of eventsFor("inmemory")) await journal.append(input);
    await expectAuditorValidChain(journal, runId);
  });

  it("SqliteEventJournal validates under the auditor's replay (live-stack regression)", async () => {
    const journal = new SqliteEventJournal({ file: ":memory:" });
    const runId = "run-sqlite";
    for (const input of eventsFor("sqlite")) await journal.append(input);
    await expectAuditorValidChain(journal, runId);
    await journal.close();
  });

  it("SqliteEventJournal.validateChain agrees with the write path", async () => {
    const journal = new SqliteEventJournal({ file: ":memory:" });
    const runId = "run-sqlite-verify";
    for (const input of eventsFor("sqlite-verify")) await journal.append(input);
    // The journal's own integrity replay must pass on its own writes.
    expect(
      () => (journal as unknown as { verifyChain(r: string): string }).verifyChain(runId)
    ).not.toThrow();
    await journal.close();
  });
});
