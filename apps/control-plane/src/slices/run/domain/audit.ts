/**
 * S3* audit domain (Slice 1, spec §S3* Audit Rules).
 *
 * The audit is an *executable authority*: it inspects a run's durable event
 * history (read-only) and emits findings with a stable severity. It never
 * mutates operational history (check 15) and lives in a separate application
 * service from the S1 executor (check 14).
 *
 * Severity semantics (spec §S3*):
 *   info     observation only
 *   warning  non-fatal inconsistency
 *   error    run evidence is invalid
 *   critical system viability or audit integrity is threatened
 * A critical finding raises an algedonic event and degrades readiness.
 */
import { FINDING_SEVERITIES, type FindingSeverity } from "@cases/contracts";

/** Stable machine-readable finding codes (Slice 1). */
export const AUDIT_FINDING_CODES = [
  "requested-count",
  "admitted-count",
  "rejected-run-started",
  "terminal-count",
  "sequence-gap",
  "hash-chain-break",
  "projection-mismatch",
  "message-pairing",
  "cancellation-order",
  "usage-over-budget",
  "reasoning-persisted",
  "policy-version-mismatch",
  "missing-correlation"
] as const;
export type AuditFindingCode = (typeof AUDIT_FINDING_CODES)[number];

/** One recorded audit inconsistency. */
export interface AuditFinding {
  readonly severity: FindingSeverity;
  readonly code: AuditFindingCode;
  /** Human-safe summary. Never raw model reasoning or secrets. */
  readonly summary: string;
}

/** Audit outcome for a run (spec: critical → failed, error → degraded). */
export const AUDIT_OUTCOMES = ["passed", "degraded", "failed"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/** The full result of auditing one run. */
export interface AuditReport {
  readonly runId: string;
  readonly outcome: AuditOutcome;
  readonly findings: readonly AuditFinding[];
  readonly checkedAt: string;
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  info: 0,
  warning: 1,
  error: 2,
  critical: 3
};

export function severityRank(s: FindingSeverity): number {
  return SEVERITY_RANK[s];
}

/** Highest severity among findings (info when none). */
export function maxSeverity(findings: readonly AuditFinding[]): FindingSeverity {
  let worst: FindingSeverity = "info";
  for (const f of findings) {
    if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[worst]) worst = f.severity;
  }
  return worst;
}

/** Map the worst severity to an outcome (spec §S3* severity table). */
export function outcomeFor(findings: readonly AuditFinding[]): AuditOutcome {
  const worst = maxSeverity(findings);
  if (worst === "critical") return "failed";
  if (worst === "error") return "degraded";
  return "passed";
}

/**
 * The audit's event sink: a callback the service uses to raise a finding as
 * a durable event. The service itself stays free of journal/ID imports so
 * the check logic is pure and unit-testable; the application layer (see
 * RunAuditor) wires this to the journal.
 */
export type AuditFindingSink = (
  finding: AuditFinding
) => Promise<void>;

/** Sanity: FINDING_SEVERITIES order is the severity ranking. */
export const SEVERITY_ORDER: readonly FindingSeverity[] = FINDING_SEVERITIES;
