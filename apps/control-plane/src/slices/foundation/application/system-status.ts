/**
 * System status use case (S3/S4 composition, Slice 0).
 *
 * Composes the read-only system ports into the /api/v1/system aggregate,
 * /api/v1/system/ports, /api/v1/system/capabilities and the readiness
 * component set. Framework-agnostic: depends only on domain types and
 * declared ports.
 */
import { deriveReadinessState, READINESS_COMPONENTS } from "../domain/health.js";
import type { ComponentHealth, ReadinessReport } from "../domain/health.js";
import type {
  InferenceStatus,
  MigrationState,
  SystemCapabilities,
  SystemPorts,
  SystemStatus,
} from "../domain/system.js";
import type {
  ConstitutionPort,
  InferenceStatusPort,
  MigrationStatePort,
  PortsPort,
  ReadinessPort,
  SystemIdentityPort,
} from "../ports/system.js";
import type { ClockPort } from "../ports/supporting.js";

export interface SystemStatusUseCaseDeps {
  readonly identity: SystemIdentityPort;
  readonly inference: InferenceStatusPort;
  readonly migrations: MigrationStatePort;
  readonly constitution: ConstitutionPort;
  readonly ports: PortsPort;
  readonly readiness: ReadinessPort;
  readonly clock: ClockPort;
  readonly policyVersion: string;
}

export class SystemStatusUseCase {
  constructor(private readonly deps: SystemStatusUseCaseDeps) {}

  async status(): Promise<SystemStatus> {
    const [identity, inference, migrations, constitution, capabilities, components] =
      await Promise.all([
        this.deps.identity.identity(),
        this.deps.inference.status(),
        this.deps.migrations.state(),
        this.deps.constitution.facts(),
        this.deps.constitution.capabilities(),
        this.deps.readiness.components()
      ]);
    const now = this.deps.clock.now();
    const state = deriveReadinessState(components);
    return {
      system: {
        name: identity.name,
        descriptor: identity.descriptor,
        version: identity.version,
        state,
        startedAt: identity.startedAt,
        now
      },
      readiness: components,
      inference,
      migrations,
      constitution,
      policyVersion: this.deps.policyVersion
    };
  }

  async readiness(): Promise<ReadinessReport> {
    const components = await this.deps.readiness.components();
    return {
      state: deriveReadinessState(components),
      checkedAt: this.deps.clock.now(),
      components: components.slice(0, READINESS_COMPONENTS.length)
    };
  }

  async ports(): Promise<SystemPorts> {
    return this.deps.ports.manifest();
  }

  async capabilities(): Promise<SystemCapabilities> {
    const capabilities = await this.deps.constitution.capabilities();
    return {
      policyVersion: this.deps.policyVersion,
      allowed: capabilities.allowed,
      denied: capabilities.denied,
      operational: [
        { slice: 0, name: "walking-skeleton", capability: "system.status" },
        { slice: 1, name: "streamed-conversation", capability: "conversation.run" }
      ]
    };
  }
}

export type { ComponentHealth, InferenceStatus, MigrationState };
