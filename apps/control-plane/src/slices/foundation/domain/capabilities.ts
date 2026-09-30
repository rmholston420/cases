/**
 * Capability identifiers (constitution v1, spec §Constitution → initialCapabilities).
 *
 * A capability is named authority to perform a class of action. The
 * constitution's initialCapabilities.allowed/denied sets are the only
 * source of truth; this module provides typed identifiers and membership
 * checks. Forbidden capabilities must remain unavailable (DoD: governance).
 */

export type CapabilityId =
  // allowed (constitution v1)
  | "model.discover"
  | "model.chat"
  | "run.create"
  | "run.cancel"
  | "run.read"
  | "telemetry.emit"
  // denied (constitution v1)
  | "filesystem.read"
  | "filesystem.write"
  | "process.execute"
  | "network.external"
  | "secret.read"
  | "repository.modify"
  | "container.create";

export const ALLOWED_CAPABILITIES_V1: readonly CapabilityId[] = [
  "model.discover",
  "model.chat",
  "run.create",
  "run.cancel",
  "run.read",
  "telemetry.emit",
] as const;

export const DENIED_CAPABILITIES_V1: readonly CapabilityId[] = [
  "filesystem.read",
  "filesystem.write",
  "process.execute",
  "network.external",
  "secret.read",
  "repository.modify",
  "container.create",
] as const;

/** A capability set as owned by the constitution (S5). */
export interface CapabilitySet {
  readonly allowed: readonly CapabilityId[];
  readonly denied: readonly CapabilityId[];
}

export function isAllowed(capabilities: CapabilitySet, id: CapabilityId): boolean {
  return capabilities.allowed.includes(id);
}

export function isDenied(capabilities: CapabilitySet, id: CapabilityId): boolean {
  return capabilities.denied.includes(id) && !capabilities.allowed.includes(id);
}
