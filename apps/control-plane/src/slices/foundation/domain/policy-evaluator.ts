/**
 * S5 policy evaluator (pure domain logic, executable authority).
 *
 * Evaluates a proposed command against a constitution-owned capability
 * set. Fail-closed (invariant fail-closed): an unknown capability or a
 * missing capability set is a denial, never a default allow.
 */
import type { CapabilitySet } from "./capabilities.js";
import { isAllowedDecision } from "./policy.js";
import type { PolicyDecision, ProposedCommand } from "./policy.js";

export function evaluatePolicy(
  capabilities: CapabilitySet,
  command: ProposedCommand
): PolicyDecision {
  const { capability } = command;
  if (capabilities.allowed.includes(capability)) {
    return {
      status: "allow",
      capability,
      reason: `capability ${capability} is granted by the constitution`
    };
  }
  if (capabilities.denied.includes(capability)) {
    return {
      status: "deny",
      capability,
      reason: `capability ${capability} is explicitly denied by the constitution`
    };
  }
  // Unknown capability: fail closed.
  return {
    status: "deny",
    capability,
    reason: `capability ${capability} is not declared by the constitution`
  };
}

export { isAllowedDecision };
