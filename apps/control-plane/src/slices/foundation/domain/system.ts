/**
 * System status model (spec §Slice 0 → required backend endpoints).
 *
 * GET /api/v1/system returns this aggregate: control-plane health,
 * inference endpoint status, configured ports, constitution version and
 * digest, and database migration state.
 */
import type { ComponentHealth, OverallState } from "./health.js";

export interface SystemInfo {
  readonly name: string;
  readonly descriptor: string;
  readonly version: string;
  readonly state: OverallState;
  readonly startedAt: string;
  readonly now: string;
}

export interface InferenceStatus {
  readonly state: "reachable" | "unreachable" | "degraded";
  readonly baseUrl: string;
  readonly modelId: string | null;
  readonly contextSize: number | null;
  /** Number of inference slots (max concurrent runs) from /props. */
  readonly slots: number | null;
  readonly lastCheckedAt: string;
  readonly lastSuccessAt: string | null;
}

export interface MigrationState {
  readonly applied: number;
  readonly expected: number;
  readonly current: boolean;
  readonly lastVersion: number | null;
  readonly lastAppliedAt: string | null;
}

export interface SystemStatus {
  readonly system: SystemInfo;
  readonly readiness: readonly ComponentHealth[];
  readonly inference: InferenceStatus;
  readonly migrations: MigrationState;
  readonly constitution: {
    readonly version: string;
    readonly digest: `sha256:${string}`;
  };
  readonly policyVersion: string;
}

export interface SystemPorts {
  readonly allocatedAt: string;
  readonly reservedExcluded: readonly number[];
  readonly controlPlane: number;
  readonly testInstance: number;
  /** Raw manifest for transparency. */
  readonly manifest: Record<string, unknown>;
}

export interface SystemCapabilities {
  readonly policyVersion: string;
  readonly allowed: readonly string[];
  readonly denied: readonly string[];
  /** Slices with operational capability in this build. */
  readonly operational: readonly { slice: number; name: string; capability: string }[];
}
