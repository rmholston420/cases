// Foundation (walking skeleton) slice — public API.
// Only this index is importable from other slices (ADR-0003).
export {
  ALLOWED_CAPABILITIES_V1,
  DENIED_CAPABILITIES_V1,
} from "./domain/capabilities.js";
export type { CapabilityId, CapabilitySet } from "./domain/capabilities.js";
export { isAllowed, isDenied } from "./domain/capabilities.js";
export type {
  ComponentHealth,
  ComponentState,
  LivenessReport,
  OverallState,
  ReadinessComponent,
  ReadinessReport,
} from "./domain/health.js";
export {
  deriveReadinessState,
  isReady,
  READINESS_COMPONENTS,
} from "./domain/health.js";
export type {
  AlgedonicSeverity,
  AlgedonicSignal,
  PolicyDecision,
  ProposedCommand,
} from "./domain/policy.js";
export { allow, deny, ALGEDONIC_TRIGGERS_V1 } from "./domain/policy.js";
export { evaluatePolicy } from "./domain/policy-evaluator.js";
export type {
  InferenceStatus,
  MigrationState,
  SystemCapabilities,
  SystemInfo,
  SystemPorts,
  SystemStatus,
} from "./domain/system.js";
export type {
  SystemIdentityPort,
  InferenceStatusPort,
  MigrationStatePort,
  ConstitutionPort,
  PortsPort,
  ReadinessPort,
} from "./ports/system.js";
export type { PolicyPort, AlgedonicPort } from "./ports/governance.js";
export type {
  ClockPort,
  IdGeneratorPort,
  IdNamespace,
  Instant,
} from "./ports/supporting.js";
export {
  FixedClock,
  RandomIdGenerator,
  SequentialIdGenerator,
  SystemClock,
} from "./ports/supporting.js";
export type { SystemStatusUseCaseDeps } from "./application/system-status.js";
export { SystemStatusUseCase } from "./application/system-status.js";
