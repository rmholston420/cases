/**
 * Foundation (walking skeleton) ports (Slice 0).
 *
 * The application use case composes these read-only ports into the
 * /api/v1/system status aggregate. Adapters implement them:
 * persistence → MigrationStatePort, inference discovery →
 * InferenceStatusPort, config/constitution adapters for the rest.
 */
import type { CapabilitySet } from "../domain/capabilities.js";
import type { ComponentHealth } from "../domain/health.js";
import type {
  InferenceStatus,
  MigrationState,
  SystemPorts,
} from "../domain/system.js";

/** Immutable build/instance metadata of the control plane. */
export interface SystemIdentityPort {
  identity(): Promise<{
    name: string;
    descriptor: string;
    version: string;
    startedAt: string;
  }>;
}

/** S4 model discovery snapshot (latest successful probe). */
export interface InferenceStatusPort {
  status(): Promise<InferenceStatus>;
}

/** Persistence migration state (checksums verified). */
export interface MigrationStatePort {
  state(): Promise<MigrationState>;
}

/** S5 constitution facts (validated at startup). */
export interface ConstitutionPort {
  facts(): Promise<{
    version: string;
    digest: `sha256:${string}`;
  }>;
  capabilities(): Promise<CapabilitySet>;
}

/** Persisted port allocation manifest. */
export interface PortsPort {
  manifest(): Promise<SystemPorts>;
}

/** Readiness component probe (database, migrations, constitution, inference). */
export interface ReadinessPort {
  components(): Promise<readonly ComponentHealth[]>;
}
