import { describe, expect, it } from "vitest";
import { InMemoryJournal } from "@cases/event-journal";
import {
  ReadinessRegistry,
  type ReadinessProbe
} from "../../src/slices/foundation/adapters/readiness-registry.js";
import { JournalAlgedonicRaiser } from "../../src/slices/foundation/adapters/journal-algedonic-raiser.js";
import {
  deriveReadinessState,
  FixedClock,
  READINESS_COMPONENTS,
  type AlgedonicSignal,
  type ComponentState
} from "../../src/slices/foundation/index.js";

/** Four healthy probes (database, migrations, constitution, inference). */
function healthyProbes(): ReadinessProbe[] {
  return READINESS_COMPONENTS.map(
    (name) =>
      ({
        name,
        probe: async () => ({ state: "ok" })
      }) as ReadinessProbe
  );
}

/** One probe per component with a scripted state (default ok). */
function scriptedProbes(states: Partial<Record<string, ComponentState>>): ReadinessProbe[] {
  return READINESS_COMPONENTS.map(
    (name) =>
      ({
        name,
        probe: async () => ({ state: states[name] ?? "ok" })
      }) as ReadinessProbe
  );
}

const CRITICAL_SIGNAL: AlgedonicSignal = {
  trigger: "event_sequence_corruption",
  severity: "critical",
  summary: "audit finding hash-chain-break: event 3: previousHash mismatch",
  runId: "11111111-1111-7111-8111-111111111111",
  raisedAt: "2026-09-30T13:00:00.000Z"
};

describe("G1c-2 readiness registry", () => {
  it("all-healthy probes read back as ready", async () => {
    const registry = new ReadinessRegistry(healthyProbes());
    const components = await registry.components();
    expect(components.map((c) => c.name)).toEqual([...READINESS_COMPONENTS]);
    expect(deriveReadinessState(components)).toBe("ready");
  });

  it("a probe-reported failure reads back as unavailable", async () => {
    const registry = new ReadinessRegistry(scriptedProbes({ inference: "failed" }));
    const components = await registry.components();
    expect(deriveReadinessState(components)).toBe("unavailable");
  });

  it("a degradation lowers an ok probe to degraded (overall degraded)", async () => {
    const registry = new ReadinessRegistry(healthyProbes());
    registry.degrade("inference", "critical algedonic signal for run 1111…");
    const components = await registry.components();
    const inference = components.find((c) => c.name === "inference");
    expect(inference?.state).toBe("degraded");
    expect(inference?.detail).toContain("critical algedonic signal");
    expect(deriveReadinessState(components)).toBe("degraded");
    expect(registry.hasDegradation()).toBe(true);
  });

  it("a degradation never masks a probe-reported failure", async () => {
    const registry = new ReadinessRegistry(scriptedProbes({ inference: "failed" }));
    registry.degrade("inference", "degraded by audit");
    const components = await registry.components();
    const inference = components.find((c) => c.name === "inference");
    expect(inference?.state).toBe("failed");
  });

  it("rejects a probe set that does not cover the fixed components", () => {
    expect(() => new ReadinessRegistry(healthyProbes().slice(0, 3))).toThrow(/4 probes/);
    const three = healthyProbes().slice(0, 3);
    three.push({ name: "inference", probe: async () => ({ state: "ok" }) } as ReadinessProbe);
    // duplicate, but full size: still valid names — covered; the missing
    // case is the 3-probe one above.
    expect(() => new ReadinessRegistry(three)).not.toThrow();
  });
});

describe("G1c-2 journal algedonic raiser", () => {
  function counterIds() {
    let n = 0;
    return { newId: () => `evt-${++n}` };
  }

  it("journals the signal on the run lane with the spec payload", async () => {
    const journal = new InMemoryJournal();
    const registry = new ReadinessRegistry(healthyProbes());
    const raiser = new JournalAlgedonicRaiser({
      journal,
      readiness: registry,
      clock: new FixedClock(),
      ids: counterIds(),
      degradedComponent: "inference",
      policyVersion: () => "cases.dev/v1@1.0.0"
    });
    await raiser.raise(CRITICAL_SIGNAL);
    const events = await journal.read(CRITICAL_SIGNAL.runId!);
    expect(events.length).toBe(1);
    expect(events[0]?.type).toBe("cases.algedonic.signal-raised.v1");
    expect(events[0]?.dataschema).toContain("#algedonicSignalRaised");
    expect(events[0]?.data).toEqual({
      trigger: CRITICAL_SIGNAL.trigger,
      severity: "critical",
      summary: CRITICAL_SIGNAL.summary
    });
    // critical → readiness degraded
    const components = await registry.components();
    expect(deriveReadinessState(components)).toBe("degraded");
  });

  it("a non-critical signal journals but does not degrade", async () => {
    const journal = new InMemoryJournal();
    const registry = new ReadinessRegistry(healthyProbes());
    const raiser = new JournalAlgedonicRaiser({
      journal,
      readiness: registry,
      clock: new FixedClock(),
      ids: counterIds(),
      degradedComponent: "inference",
      policyVersion: () => "cases.dev/v1@1.0.0"
    });
    await raiser.raise({ ...CRITICAL_SIGNAL, severity: "warning" });
    expect((await journal.read(CRITICAL_SIGNAL.runId!)).length).toBe(1);
    const components = await registry.components();
    expect(deriveReadinessState(components)).toBe("ready");
  });

  it("a journal failure on a critical signal degrades as fallback AND re-throws", async () => {
    const registry = new ReadinessRegistry(healthyProbes());
    const raiser = new JournalAlgedonicRaiser({
      journal: {
        append: async () => {
          throw new Error("disk full");
        }
      },
      readiness: registry,
      clock: new FixedClock(),
      ids: counterIds(),
      degradedComponent: "inference",
      policyVersion: () => "cases.dev/v1@1.0.0"
    });
    await expect(raiser.raise(CRITICAL_SIGNAL)).rejects.toThrow("disk full");
    const components = await registry.components();
    expect(deriveReadinessState(components)).toBe("degraded");
    expect(components.find((c) => c.name === "inference")?.detail).toContain("disk full");
  });

  it("refuses to raise a signal without a runId", async () => {
    const journal = new InMemoryJournal();
    const registry = new ReadinessRegistry(healthyProbes());
    const raiser = new JournalAlgedonicRaiser({
      journal,
      readiness: registry,
      clock: new FixedClock(),
      ids: counterIds(),
      degradedComponent: "inference",
      policyVersion: () => "cases.dev/v1@1.0.0"
    });
    // exactOptionalPropertyTypes: build a signal WITHOUT the runId key.
    const { runId: _omitted, ...withoutRunId } = CRITICAL_SIGNAL;
    await expect(raiser.raise(withoutRunId)).rejects.toThrow(/no runId/);
  });
});
