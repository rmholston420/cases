/**
 * Hash-chain utilities (spec §Event rules: "Events contain hashes for
 * corruption detection"; §SQLite design step 4).
 *
 * Canonical serialization: stable-key JSON. Each event hash is
 * SHA-256 over canonical({ previousHash, envelope }), forming a verifiable
 * chain per run.
 */
import { createHash } from "node:crypto";

/** Stable-key JSON: sorted object keys, no insignificant whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeys(value[key]);
    }
    return out;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Compute an event hash from the previous hash and the stored envelope. */
export function computeEventHash(
  previousHash: string,
  event: Record<string, unknown>
): string {
  const { eventHash: _ignored, ...envelope } = event;
  return sha256Hex(canonicalJson({ previousHash, envelope }));
}

export const GENESIS_HASH = "";
