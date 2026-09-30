/**
 * S5 governance ports (spec §Governance ports).
 *
 * The policy evaluator and the algedonic channel are executable
 * authorities: the policy evaluator returns typed decisions, the
 * algedonic port records exceptional alerts that bypass normal
 * coordination and raise readiness degradation on critical findings.
 */
import type { AlgedonicSignal, PolicyDecision, ProposedCommand } from "../domain/policy.js";

export interface PolicyPort {
  evaluate(command: ProposedCommand): Promise<PolicyDecision>;
  /** Constitution policy version string, e.g. "cases.dev/v1@1.0.0". */
  policyVersion(): string;
}

export interface AlgedonicPort {
  raise(signal: AlgedonicSignal): Promise<void>;
}
