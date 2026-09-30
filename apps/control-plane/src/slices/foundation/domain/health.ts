/**
 * Health and readiness models (spec §Slice 0 → Health semantics).
 *
 * /healthz: process alive — never performs expensive checks.
 * /readyz: database writable, constitution valid, migrations current,
 *          llama.cpp /health reachable. Dependency failure → 503.
 * Component states never expose sensitive details.
 */

export type ComponentState = "ok" | "degraded" | "failed";

export type OverallState = "healthy" | "ready" | "degraded" | "unavailable";

export interface ComponentHealth {
  readonly name: string;
  readonly state: ComponentState;
  /** Human-safe detail; never includes secrets, URLs with credentials, or env dumps. */
  readonly detail?: string;
}

/** Process liveness — cheap, always 200 while the event loop runs. */
export interface LivenessReport {
  readonly state: OverallState;
  readonly checkedAt: string;
}

/** Readiness — aggregated component states; 503 when not ready. */
export interface ReadinessReport {
  readonly state: OverallState;
  readonly checkedAt: string;
  readonly components: readonly ComponentHealth[];
}

/** Fixed readiness component set for Slices 0/1 (order is display order). */
export const READINESS_COMPONENTS = [
  "database",
  "migrations",
  "constitution",
  "inference",
] as const;

export type ReadinessComponent = (typeof READINESS_COMPONENTS)[number];

export function isReady(report: ReadinessReport): boolean {
  return report.state === "ready" || report.state === "healthy";
}

/** Map a component set to an overall readiness state (spec: failure → 503). */
export function deriveReadinessState(components: readonly ComponentHealth[]): OverallState {
  const failed = components.some((c) => c.state === "failed");
  if (failed) return "unavailable";
  const degraded = components.some((c) => c.state === "degraded");
  if (degraded) return "degraded";
  return "ready";
}
