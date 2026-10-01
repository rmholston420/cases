import { describe, expect, it } from "vitest";
import { ALGEDONIC_TRIGGERS_V1 } from "../../src/slices/foundation/index.js";
import {
  FINDING_CODE_TO_TRIGGER,
  algedonicSignalForFinding,
  triggerForFindingCode,
  type AlgedonicTriggerId
} from "../../src/slices/run/application/algedonic-signal.js";
import { AUDIT_FINDING_CODES } from "../../src/slices/run/domain/audit.js";
import type { AuditFinding } from "../../src/slices/run/domain/audit.js";

const CRITICAL: AuditFinding = {
  severity: "critical",
  code: "hash-chain-break",
  summary: "event 3: previousHash does not match prior event hash"
};
const RUN_ID = "11111111-1111-7111-8111-111111111111";
const RAISED_AT = "2026-09-30T13:00:00.000Z";

describe("G1c-1 algedonic signal construction (ADR-0014)", () => {
  it("every Slice 1 finding code maps to a known S5 trigger", () => {
    for (const code of AUDIT_FINDING_CODES) {
      const trigger = FINDING_CODE_TO_TRIGGER[code];
      expect(ALGEDONIC_TRIGGERS_V1.includes(trigger)).toBe(true);
    }
  });

  it("policy-boundary findings map to policy_bypass_attempt", () => {
    expect(triggerForFindingCode("rejected-run-started")).toBe("policy_bypass_attempt");
    expect(triggerForFindingCode("policy-version-mismatch")).toBe("policy_bypass_attempt");
  });

  it("durability findings map to event_sequence_corruption", () => {
    expect(triggerForFindingCode("sequence-gap")).toBe("event_sequence_corruption");
    expect(triggerForFindingCode("hash-chain-break")).toBe("event_sequence_corruption");
    expect(triggerForFindingCode("message-pairing")).toBe("event_sequence_corruption");
  });

  it("audit-integrity findings map to audit_journal_failure", () => {
    for (const code of [
      "requested-count",
      "admitted-count",
      "terminal-count",
      "projection-mismatch",
      "cancellation-order",
      "usage-over-budget",
      "missing-correlation"
    ] as const) {
      expect(triggerForFindingCode(code)).toBe("audit_journal_failure");
    }
  });

  it("leaked reasoning is a sandbox-integrity failure", () => {
    expect(triggerForFindingCode("reasoning-persisted")).toBe("sandbox_integrity_failure");
  });

  it("an unknown future finding code falls through to audit_journal_failure", () => {
    // Cast simulates a finding code added after this map was written.
    const unknown = "future-check" as unknown as AuditFinding["code"];
    expect(triggerForFindingCode(unknown)).toBe("audit_journal_failure");
  });

  it("a critical finding yields a signal with the mapped trigger", () => {
    const signal = algedonicSignalForFinding(CRITICAL, RUN_ID, RAISED_AT);
    expect(signal).not.toBeNull();
    expect(signal?.trigger).toBe("event_sequence_corruption");
    expect(signal?.severity).toBe("critical");
    expect(signal?.runId).toBe(RUN_ID);
    expect(signal?.raisedAt).toBe(RAISED_AT);
    expect(signal?.summary).toContain("hash-chain-break");
    // The summary is the finding's own text — it must not grow a second
    // copy of the trigger vocabulary or any raw payload.
    expect(signal?.summary).not.toContain("sha256:");
  });

  it("non-critical findings never raise", () => {
    for (const severity of ["info", "warning", "error"] as const) {
      const f: AuditFinding = {
        severity,
        code: "hash-chain-break",
        summary: "non-critical"
      };
      expect(algedonicSignalForFinding(f, RUN_ID, RAISED_AT)).toBeNull();
    }
  });

  it("the trigger type is the closed S5 vocabulary", () => {
    const v: AlgedonicTriggerId = "audit_journal_failure";
    expect(ALGEDONIC_TRIGGERS_V1).toContain(v);
  });
});
