// Run slice — public API (ADR-0003: only this index is importable from
// other slices).
export {
  DEFAULT_BUDGET,
  HARD_OUTPUT_MAXIMUM,
  RUN_LIMITS,
  SLICE1_DISCONNECT_POLICY,
  admitRun,
  createRun,
  isTerminal,
  markCancelled,
  markCompleted,
  markFailed,
  requestCancellation,
  requestedEvent,
  startRun,
  validateRunRequest
} from "./domain/run.js";
export type {
  CreateRunCommand,
  CreateRunResult,
  RunRecord
} from "./application/run-orchestrator.js";
export { rebuildProjections } from "./application/run-projection.js";
export { RunOrchestrator } from "./application/run-orchestrator.js";
export type { AuditProjection, RunAuditorDeps } from "./application/audit-service.js";
export { RunAuditor } from "./application/audit-service.js";
export type {
  AuditCompletionDeps,
  AuditCompletionResult
} from "./application/audit-completion.js";
export { AuditCompletionService } from "./application/audit-completion.js";
export type { TerminalAuditPort } from "./application/run-orchestrator.js";
export {
  ORPHAN_RECOVERED_ERROR_CODE,
  recoverOrphanedRuns,
  type OrphanRecoveryDeps,
  type OrphanRecoveryResult,
  type OrphanSkipReason
} from "./application/orphan-recovery.js";
export type {
  InferenceErrorCode,
  InferenceFrame,
  InferencePort,
  InferenceRequest,
  InferenceResult,
  RunLeasePort
} from "./ports/inference.js";
export type {
  AuditFinding,
  AuditFindingCode,
  AuditOutcome,
  AuditReport
} from "./domain/audit.js";
export {
  AUDIT_FINDING_CODES,
  AUDIT_OUTCOMES,
  maxSeverity,
  outcomeFor,
  severityRank
} from "./domain/audit.js";
export type {
  DisconnectPolicy,
  Run,
  RunBudget,
  RunEventDraft,
  RunTransition
} from "./domain/run.js";
export {
  AdmissionDeniedError,
  InferenceError,
  PolicyDeniedError,
  QueueFullError,
  RunDomainError,
  RunNotFoundError,
  RunRequestInvalidError
} from "./domain/errors.js";
