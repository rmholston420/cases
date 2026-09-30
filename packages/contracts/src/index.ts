/**
 * @cases/contracts — committed wire contracts for CASES.
 *
 * JSON Schemas live under ./schemas (JSON Schema 2020-12) and are the
 * single source of truth for wire shapes. This module exports typed
 * mirrors and the versioned event-type registry so the journal, API and
 * web GUI all agree on names without duplicating them.
 */

/** Versioned event types (spec §Initial event types). Never redefined. */
export const EVENT_TYPES = [
  "cases.run.requested.v1",
  "cases.run.admitted.v1",
  "cases.run.rejected.v1",
  "cases.run.started.v1",
  "cases.inference.connected.v1",
  "cases.message.started.v1",
  "cases.message.content-appended.v1",
  "cases.message.completed.v1",
  "cases.inference.usage-recorded.v1",
  "cases.inference.timing-recorded.v1",
  "cases.run.cancellation-requested.v1",
  "cases.run.cancelled.v1",
  "cases.run.completed.v1",
  "cases.run.failed.v1",
  "cases.audit.completed.v1",
  "cases.audit.finding-raised.v1",
  "cases.algedonic.signal-raised.v1",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_DATASCHEMAS: Record<EventType, string> = {
  "cases.run.requested.v1": "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
  "cases.run.admitted.v1": "https://cases.dev/schemas/event-payloads.schema.json#runAdmitted",
  "cases.run.rejected.v1": "https://cases.dev/schemas/event-payloads.schema.json#runRejected",
  "cases.run.started.v1": "https://cases.dev/schemas/event-payloads.schema.json#runStarted",
  "cases.inference.connected.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#inferenceConnected",
  "cases.message.started.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#messageStarted",
  "cases.message.content-appended.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#messageContentAppended",
  "cases.message.completed.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#messageCompleted",
  "cases.inference.usage-recorded.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#usageRecorded",
  "cases.inference.timing-recorded.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#timingRecorded",
  "cases.run.cancellation-requested.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#cancellationRequested",
  "cases.run.cancelled.v1": "https://cases.dev/schemas/event-payloads.schema.json#runCancelled",
  "cases.run.completed.v1": "https://cases.dev/schemas/event-payloads.schema.json#runCompleted",
  "cases.run.failed.v1": "https://cases.dev/schemas/event-payloads.schema.json#runFailed",
  "cases.audit.completed.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#auditCompleted",
  "cases.audit.finding-raised.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#findingRaised",
  "cases.algedonic.signal-raised.v1":
    "https://cases.dev/schemas/event-payloads.schema.json#algedonicSignalRaised",
};

/** Terminal run reasons (spec §Run state machine). */
export const TERMINAL_REASONS = ["completed", "cancelled", "failed"] as const;
export type TerminalReason = (typeof TERMINAL_REASONS)[number];

export const RUN_STATUSES = [
  "requested",
  "admitted",
  "started",
  "completed",
  "cancelled",
  "failed",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const ALGEDONIC_TRIGGERS = [
  "policy_bypass_attempt",
  "event_sequence_corruption",
  "audit_journal_failure",
  "uncontrolled_resource_growth",
  "cancellation_failure",
  "unexpected_external_network_attempt",
  "verifier_worker_disagreement",
  "sandbox_integrity_failure",
] as const;
export type AlgedonicTrigger = (typeof ALGEDONIC_TRIGGERS)[number];

export const FINDING_SEVERITIES = ["info", "warning", "error", "critical"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export const API_BASE_PATH = "/api/v1";
export const PROBLEM_CONTENT_TYPE = "application/problem+json";
