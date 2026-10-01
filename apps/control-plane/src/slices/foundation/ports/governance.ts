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
  /**
   * The governing constitution's own version (e.g. "1.0.0"). DoD:
   * "Every run records constitution version and digest."
   */
  constitutionVersion(): string;
  /**
   * SHA-256 digest of the governing constitution bytes (DoD: "Every run
   * records constitution version and digest"). Recorded on the run
   * mandate so S3* can detect any constitution change applied out-of-band.
   */
  constitutionDigest(): `sha256:${string}`;
}

export interface AlgedonicPort {
  raise(signal: AlgedonicSignal): Promise<void>;
}
