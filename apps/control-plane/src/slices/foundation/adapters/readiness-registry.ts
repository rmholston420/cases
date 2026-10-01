/**
 * Readiness registry (Slice 1, spec §S3*: "critical findings … degrade
 * readiness"; §Health semantics: readiness exposes component states).
 *
 * Concrete ReadinessPort (foundation): at each call it runs the injected
 * component probes (database, migrations, constitution, inference — the
 * fixed READINESS_COMPONENTS set) and MERGES them with in-process
 * degradations raised by the algedonic channel. A degraded component
 * reports "degraded" with a human-safe detail (never secrets, never raw
 * model reasoning) and drags the overall readiness state to "degraded"
 * via the pure deriveReadinessState.
 *
 * Probes are injected as closures so this adapter stays free of concrete
 * adapters (it depends on nothing but the port it implements) and the
 * unit tests can substitute fakes.
 */
import type { ComponentHealth, ComponentState, ReadinessComponent } from "../domain/health.js";
import { READINESS_COMPONENTS } from "../domain/health.js";
import type { ReadinessPort } from "../ports/system.js";

/** One component probe: returns ok/degraded/failed (and an optional detail). */
export interface ReadinessProbeResult {
  readonly state: ComponentState;
  readonly detail?: string;
}
export interface ReadinessProbe {
  readonly name: ReadinessComponent;
  probe(): Promise<ReadinessProbeResult>;
}

export class ReadinessRegistry implements ReadinessPort {
  private readonly degradations = new Map<ReadinessComponent, string>();

  constructor(private readonly probes: readonly ReadinessProbe[]) {
    // The probe set must cover the fixed component set exactly (display
    // order is the component set's order).
    const names = this.probes.map((p) => p.name);
    if (names.length !== READINESS_COMPONENTS.length) {
      throw new Error(
        `ReadinessRegistry: expected ${READINESS_COMPONENTS.length} probes, got ${names.length}`
      );
    }
    for (const component of READINESS_COMPONENTS) {
      if (!names.includes(component)) {
        throw new Error(`ReadinessRegistry: missing probe for component "${component}"`);
      }
    }
  }

  /**
   * Record an in-process degradation for one component (raised by the
   * algedonic channel on critical audit findings). Monotonic for the
   * process lifetime: a degraded component stays degraded until restart
   * (spec: a critical finding threatens system viability — a human or a
   * restart decides recovery, not a later probe).
   */
  degrade(component: ReadinessComponent, detail: string): void {
    this.degradations.set(component, detail);
  }

  async components(): Promise<readonly ComponentHealth[]> {
    const results = await Promise.all(
      this.probes.map(async (p) => ({ name: p.name, result: await p.probe() }))
    );
    const byName = new Map(results.map((r) => [r.name, r.result]));
    return READINESS_COMPONENTS.map((component) => {
      const probe = byName.get(component);
      if (probe === undefined) {
        return { name: component, state: "failed" as const, detail: "probe missing" };
      }
      const detail = this.degradations.get(component);
      if (detail !== undefined) {
        // A degradation can only lower a healthy probe, never mask a
        // probe-reported failure (failure is strictly worse).
        if (probe.state === "failed") {
          return { name: component, state: "failed", detail: probe.detail ?? detail };
        }
        return { name: component, state: "degraded", detail };
      }
      return probe.detail !== undefined
        ? { name: component, state: probe.state, detail: probe.detail }
        : { name: component, state: probe.state };
    });
  }

  /** True when a critical finding has degraded this process (test/ops helper). */
  hasDegradation(): boolean {
    return this.degradations.size > 0;
  }
}
