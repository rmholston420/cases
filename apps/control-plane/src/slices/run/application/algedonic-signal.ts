/**
 * Algedonic signal construction from critical S3* audit findings (G1c-1).
 *
 * Spec §S3*: "Critical findings raise an algedonic event and degrade
 * readiness." The spec lists NO mapping between S3* finding codes and the
 * S5 algedonic trigger vocabulary (a closed 8-value enum owned by the
 * constitution), so this mapping is a recorded decision — ADR-0014.
 *
 * This module is pure: no journal, no clock (the caller stamps
 * `raisedAt`), no I/O. It lives in the run slice's APPLICATION layer
 * because it bridges two slices' vocabularies (run finding codes →
 * foundation trigger ids); a domain module would need a cross-slice
 * domain import, which the architecture rules forbid.
 */
import type { AlgedonicSignal, AlgedonicSeverity } from "../../../slices/foundation/domain/policy.js";
import type { ALGEDONIC_TRIGGERS_V1 } from "../../../slices/foundation/domain/policy.js";
import type { AuditFinding } from "../domain/audit.js";

export type AlgedonicTriggerId = (typeof ALGEDONIC_TRIGGERS_V1)[number];

/**
 * A critical finding threatens exactly one of: the policy boundary
 * (a denied run that ran anyway), the durability/integrity of the event
 * record (gaps, broken chains, leaked payloads), or the audit's own
 * ability to speak (codes added later that this map does not yet know).
 *
 * ADR-0014 records why `rejected-run-started` is a policy-bypass attempt
 * and why the default is `audit_journal_failure` rather than a guess:
 * an unclassifiable integrity threat must be surfaced under the
 * "the audit record itself is suspect" trigger, never silenced.
 */
export const FINDING_CODE_TO_TRIGGER: Record<
  AuditFinding["code"],
  AlgedonicTriggerId
> = {
  "requested-count": "audit_journal_failure",
  "admitted-count": "audit_journal_failure",
  "rejected-run-started": "policy_bypass_attempt",
  "terminal-count": "audit_journal_failure",
  "sequence-gap": "event_sequence_corruption",
  "hash-chain-break": "event_sequence_corruption",
  "projection-mismatch": "audit_journal_failure",
  "message-pairing": "event_sequence_corruption",
  "cancellation-order": "audit_journal_failure",
  "usage-over-budget": "audit_journal_failure",
  "reasoning-persisted": "sandbox_integrity_failure",
  "policy-version-mismatch": "policy_bypass_attempt",
  "missing-correlation": "audit_journal_failure"
};

/**
 * The algedonic trigger for one finding. Unknown codes (added by future
 * checks after this map was written) fall through to
 * `audit_journal_failure` — a conservative trigger that means "the audit
 * record itself needs a human", not a guess about the underlying cause.
 */
export function triggerForFindingCode(
  code: AuditFinding["code"]
): AlgedonicTriggerId {
  return FINDING_CODE_TO_TRIGGER[code] ?? "audit_journal_failure";
}

/**
 * One algedonic signal per CRITICAL finding (non-critical findings never
 * raise — spec: only critical raises and degrades readiness). The signal
 * carries only the trigger, severity, a human-safe one-line summary, the
 * run id, and a timestamp: never finding details beyond the summary
 * (the durable `cases.audit.finding-raised.v1` events carry the code).
 */
export function algedonicSignalForFinding(
  finding: AuditFinding,
  runId: string,
  raisedAt: string
): AlgedonicSignal | null {
  if (finding.severity !== "critical") {
    return null;
  }
  const severity: AlgedonicSeverity = finding.severity;
  return {
    trigger: triggerForFindingCode(finding.code),
    severity,
    summary: `audit finding ${finding.code}: ${finding.summary}`,
    runId,
    raisedAt
  };
}
