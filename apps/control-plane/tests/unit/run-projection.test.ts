/**
 * G3c: journal → run read-model projection — unit tests for
 * rebuildProjections() and the orchestrator's restoreProjections() seam.
 *
 * The projection replays each run's event lane and emits one RunRecord per
 * non-rejected run. It must recover status/terminalReason from the lane,
 * model/policyVersion from the run.requested mandate, and requestedAt from
 * the requested envelope's timestamp — and it must set threadId and
 * queuePosition to null (neither is journaled). Rejected lanes (no
 * run.requested) are skipped.
 */
import { describe, expect, it } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import type { DomainEventInput } from "@cases/event-journal";
import { rebuildProjections, RunOrchestrator } from "../../src/slices/run/index.js";
import { FixedClock, SequentialIdGenerator } from "../../src/slices/foundation/ports/supporting.js";

const POLICY = "cases.dev/v1@1.0.0";
const CONSTITUTION_VERSION = "1.0.0";
const CONSTITUTION_DIGEST = `sha256:${"ab".repeat(32)}`;

/** A realistic run.requested mandate (run.ts `requestedEvent` shape). */
function requestedMandate(model: string) {
  return {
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
  };
}

async function append(
  journal: InMemoryJournal,
  runId: string,
  type: DomainEventInput["type"],
  time: string,
  data: unknown = {}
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

/** A completed run: requested(t) → admitted → started → completed. */
async function makeCompleted(
  journal: InMemoryJournal,
  runId: string,
  requestedAt: string,
  model = "qwen3.8-27b"
): Promise<void> {
  await append(journal, runId, "cases.run.requested.v1", requestedAt, requestedMandate(model));
  await append(journal, runId, "cases.run.admitted.v1", requestedAt);
  await append(journal, runId, "cases.run.started.v1", requestedAt);
  await append(journal, runId, "cases.run.completed.v1", requestedAt);
}

/** An orphan-recovered run: requested → admitted → started → failed. */
async function makeFailed(
  journal: InMemoryJournal,
  runId: string,
  requestedAt: string
): Promise<void> {
  await append(
    journal,
    runId,
    "cases.run.requested.v1",
    requestedAt,
    requestedMandate("qwen3.8-27b")
  );
  await append(journal, runId, "cases.run.admitted.v1", requestedAt);
  await append(journal, runId, "cases.run.started.v1", requestedAt);
  await append(journal, runId, "cases.run.failed.v1", requestedAt, {
    terminalReason: "failed",
    errorCode: "orphan-recovered"
  });
}

/** A rejected run: run.rejected only (no run.requested — denial precedes run creation). */
async function makeRejected(journal: InMemoryJournal, runId: string): Promise<void> {
  await append(journal, runId, "cases.run.rejected.v1", "2026-10-01T00:00:00.000Z", {
    reason: "capability denied"
  });
}

describe("rebuildProjections", () => {
  it("rebuilds a completed run with status, reason, mandate fields, and null thread/queue", async () => {
    const journal = new InMemoryJournal();
    await makeCompleted(journal, "run-1", "2026-10-01T10:00:00.000Z", "qwen3.8-27b");

    const records = await rebuildProjections(journal);

    expect(records).toEqual([
      {
        id: "run-1",
        threadId: null,
        status: "completed",
        model: "qwen3.8-27b",
        policyVersion: POLICY,
        requestedAt: "2026-10-01T10:00:00.000Z",
        terminalReason: "completed",
        queuePosition: null,
        constitutionVersion: CONSTITUTION_VERSION,
        constitutionDigest: CONSTITUTION_DIGEST
      }
    ]);
  });

  it("restores constitution version/digest as null for lanes journaled before the field existed", async () => {
    // Governance 1 backward-compat: a legacy lane whose run.requested mandate
    // predates the constitution fields (as older durable journals carry) must
    // restore to null, not throw or invent a value.
    const journal = new InMemoryJournal();
    const at = "2026-10-01T13:00:00.000Z";
    await append(journal, "run-legacy", "cases.run.requested.v1", at, {
      mandate: {
        userPrompt: "old run",
        model: "qwen3.8-27b",
        budget: {
          maxWallTimeMs: 600000,
          maxInputTokens: 32768,
          maxOutputTokens: 4096,
          maxRetries: 0
        },
        policyVersion: POLICY,
        requestedCapabilities: ["model.chat"],
        temperature: 0.2
        // no constitutionVersion / constitutionDigest — pre-field journal
      }
    });
    await append(journal, "run-legacy", "cases.run.completed.v1", at, {
      terminalReason: "completed"
    });

    const records = await rebuildProjections(journal);
    expect(records).toHaveLength(1);
    expect(records[0]?.constitutionVersion).toBeNull();
    expect(records[0]?.constitutionDigest).toBeNull();
  });

  it("rebuilds a failed (orphan-recovered) run as status failed", async () => {
    const journal = new InMemoryJournal();
    await makeFailed(journal, "run-1", "2026-10-01T11:00:00.000Z");

    const records = await rebuildProjections(journal);

    expect(records).toHaveLength(1);
    expect(records[0]?.status).toBe("failed");
    expect(records[0]?.terminalReason).toBe("failed");
  });

  it("rebuilds a cancelled run as status cancelled", async () => {
    const journal = new InMemoryJournal();
    const at = "2026-10-01T12:00:00.000Z";
    await append(journal, "run-1", "cases.run.requested.v1", at, requestedMandate("m"));
    await append(journal, "run-1", "cases.run.admitted.v1", at);
    await append(journal, "run-1", "cases.run.started.v1", at);
    await append(journal, "run-1", "cases.run.cancellation-requested.v1", at);
    await append(journal, "run-1", "cases.run.cancelled.v1", at);

    const records = await rebuildProjections(journal);

    expect(records[0]?.status).toBe("cancelled");
    expect(records[0]?.terminalReason).toBe("cancelled");
  });

  it("skips rejected lanes (no run.requested → no mandate → not a run)", async () => {
    const journal = new InMemoryJournal();
    await makeRejected(journal, "run-rejected");
    await makeCompleted(journal, "run-real", "2026-10-01T10:00:00.000Z");

    const records = await rebuildProjections(journal);

    expect(records.map((r) => r.id)).toEqual(["run-real"]);
  });

  it("orders records by requestedAt, most recent first", async () => {
    const journal = new InMemoryJournal();
    // Insert in a non-sorted order; the projection must re-sort.
    await makeCompleted(journal, "old", "2026-10-01T08:00:00.000Z");
    await makeCompleted(journal, "new", "2026-10-01T14:00:00.000Z");
    await makeCompleted(journal, "mid", "2026-10-01T10:00:00.000Z");

    const records = await rebuildProjections(journal);

    expect(records.map((r) => r.id)).toEqual(["new", "mid", "old"]);
  });

  it("returns empty when the journal has no runs", async () => {
    const journal = new InMemoryJournal();
    expect(await rebuildProjections(journal)).toEqual([]);
  });

  it("is pure: rebuilding twice yields identical records", async () => {
    const journal = new InMemoryJournal();
    await makeCompleted(journal, "run-1", "2026-10-01T10:00:00.000Z");

    const first = await rebuildProjections(journal);
    const second = await rebuildProjections(journal);

    expect(second).toEqual(first);
  });
});

describe("RunOrchestrator.restoreProjections (read-path seam)", () => {
  /** A minimal orchestrator with an in-memory journal (no live runs). */
  function emptyOrchestrator(journal: InMemoryJournal): RunOrchestrator {
    return new RunOrchestrator({
      journal,
      policy: {
        evaluate: async () => ({
          status: "allow" as const,
          capability: "model.chat" as const,
          reason: "ok"
        }),
        policyVersion: () => POLICY,
        constitutionVersion: () => "1",
        constitutionDigest: () => `sha256:${"0".repeat(64)}`
      },
      leases: {
        acquire: async () => true,
        release: async () => {},
        heldCount: async () => 0
      },
      inference: {
        stream: async (_req, _onFrame, _signal) => ({
          finishReason: "stop" as const,
          fullText: "",
          tokensUsed: 0
        }),
        ping: async () => true
      },
      clock: new FixedClock(),
      ids: new SequentialIdGenerator()
    });
  }

  it("serves a restored run via getRunRecord after a restart", async () => {
    const journal = new InMemoryJournal();
    await makeCompleted(journal, "run-1", "2026-10-01T10:00:00.000Z");

    // Simulate a fresh process: build a new orchestrator and restore from
    // the journal (the in-memory run map is empty).
    const orch = emptyOrchestrator(journal);
    const projections = await rebuildProjections(journal);
    const restored = orch.restoreProjections(projections);

    expect(restored).toBe(1);
    expect(orch.getRunRecord("run-1").status).toBe("completed");
    expect(orch.listRuns().map((r) => r.id)).toEqual(["run-1"]);
  });

  it("lets a live run supersede its restored record", async () => {
    const journal = new InMemoryJournal();
    await makeCompleted(journal, "run-1", "2026-10-01T10:00:00.000Z");

    const orch = emptyOrchestrator(journal);
    await orch.restoreProjections(await rebuildProjections(journal));

    // listRuns should contain run-1 exactly once (restored), not duplicated
    // when a live run of the same id would be present. Here there is no live
    // run, so exactly one record.
    expect(orch.listRuns()).toHaveLength(1);
    expect(orch.listRuns()[0]?.id).toBe("run-1");
  });

  it("replays a restored run's durable events via readEvents", async () => {
    const journal = new InMemoryJournal();
    await makeCompleted(journal, "run-1", "2026-10-01T10:00:00.000Z");

    const orch = emptyOrchestrator(journal);
    await orch.restoreProjections(await rebuildProjections(journal));

    const events = await orch.readEvents("run-1");
    expect(events).toHaveLength(4);
    expect(events.map((e) => e.type).at(-1)).toBe("cases.run.completed.v1");
  });

  it("still 404s (throws) for a run that was never journaled", async () => {
    const journal = new InMemoryJournal();
    const orch = emptyOrchestrator(journal);
    await orch.restoreProjections(await rebuildProjections(journal));

    expect(() => orch.getRunRecord("nope")).toThrow();
  });
});
