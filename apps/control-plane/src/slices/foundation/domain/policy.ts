/**
 * Policy decisions and algedonic signals (S5 authority, spec §Governance ports).
 *
 * S5 evaluates a proposed command against the constitution's capability set
 * and returns a typed decision. The policy layer is an executable authority:
 * it decides, it does not role-play. Fail-closed: any policy integrity
 * failure yields a denial (invariant fail-closed).
 */
import type { CapabilityId } from "./capabilities.js";

export interface ProposedCommand {
  /** The class of action the command would perform. */
  readonly capability: CapabilityId;
  /** Bounded, machine-checkable constraint of the command. */
  readonly action: string;
  /** Correlating identifier of the requesting run (if any). */
  readonly runId?: string;
}

export type PolicyDecision =
  | { readonly status: "allow"; readonly capability: CapabilityId; readonly reason: string }
  | { readonly status: "deny"; readonly capability: CapabilityId; readonly reason: string };

export function allow(capability: CapabilityId, reason: string): PolicyDecision {
  return { status: "allow", capability, reason };
}

export function deny(capability: CapabilityId, reason: string): PolicyDecision {
  return { status: "deny", capability, reason };
}

export function isAllowedDecision(
  d: PolicyDecision
): d is Extract<PolicyDecision, { status: "allow" }> {
  return d.status === "allow";
}

/** Algedonic trigger identifiers (constitution v1 → algedonicTriggers). */
export type AlgedonicTriggerId =
  | "policy_bypass_attempt"
  | "event_sequence_corruption"
  | "audit_journal_failure"
  | "uncontrolled_resource_growth"
  | "cancellation_failure"
  | "unexpected_external_network_attempt"
  | "verifier_worker_disagreement"
  | "sandbox_integrity_failure";

export const ALGEDONIC_TRIGGERS_V1: readonly AlgedonicTriggerId[] = [
  "policy_bypass_attempt",
  "event_sequence_corruption",
  "audit_journal_failure",
  "uncontrolled_resource_growth",
  "cancellation_failure",
  "unexpected_external_network_attempt",
  "verifier_worker_disagreement",
  "sandbox_integrity_failure"
] as const;

export interface AlgedonicSignal {
  readonly trigger: AlgedonicTriggerId;
  readonly severity: AlgedonicSeverity;
  /** Human-safe summary; never contains raw model reasoning or secrets. */
  readonly summary: string;
  readonly runId?: string;
  readonly raisedAt: string;
}

export type AlgedonicSeverity = "info" | "warning" | "error" | "critical";
