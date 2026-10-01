/**
 * Audit-lane telemetry (G4c3e, spec §Observability: `cases.audit.inspect`
 * span + `cases_audit_findings_total` metric).
 *
 * A composition-layer decorator over the S3* run auditor's `inspectRun`. The
 * audit is a pure application-layer service (RunAuditor, check 14) that must
 * not import `@cases/observability` (the `core-no-framework` depcruise rule),
 * so the span + metric are applied one layer up, here, where the canonical
 * `Telemetry` port is in scope. Because it wraps the auditor the composition
 * root injects, every audit pass — the orchestrator's terminal-audit hook
 * included — gets the span in one place; no per-call-site instrumentation.
 *
 * The span name matches the spec (`cases.audit.inspect`) and the report is
 * available at exactly this boundary, so the span records `cases.run.id`, the
 * spec's `cases.audit.outcome` (passed | degraded | failed) and the finding
 * count. The `cases_audit_findings_total` counter fires once per finding,
 * broken down on the allow-listed `finding_code` + `finding_severity` (both
 * low-cardinality) plus the run id — run-scoping a metric matches the
 * journal lane's convention (G4c3b).
 *
 * When `telemetry` is absent (shell / unit paths) the factory returns the
 * inner auditor UNCHANGED, so the audit is byte-for-byte the same code the
 * operational tests already exercise — no NOOP surface to maintain.
 */
import type { Telemetry, TelemetryCounter } from "@cases/observability";
import type { AuditProjection, RunAuditor } from "../slices/run/index.js";

/** The audited-inspection surface the composition root swaps in. */
export type TelemetryAuditor = Pick<RunAuditor, "inspectRun">;

class TelemetryAuditorImpl implements TelemetryAuditor {
  private readonly findings: TelemetryCounter;

  constructor(
    private readonly inner: TelemetryAuditor,
    private readonly telemetry: Telemetry
  ) {
    this.findings = telemetry.meter.counter("cases_audit_findings_total", {
      description: "Audit findings raised across audited runs",
      unit: "findings"
    });
  }

  async inspectRun(runId: string, projection?: AuditProjection) {
    const span = this.telemetry.tracer.startSpan("cases.audit.inspect", {});
    try {
      const report = await this.inner.inspectRun(runId, projection);
      span.setAttribute("cases.run.id", runId);
      span.setAttribute("cases.audit.outcome", report.outcome);
      span.setAttribute("cases.audit.findings", report.findings.length);
      for (const finding of report.findings) {
        this.findings.add(1, {
          "cases.run.id": runId,
          "cases.audit.finding_code": finding.code,
          "cases.audit.finding_severity": finding.severity
        });
      }
      return report;
    } catch (error) {
      span.setAttribute("cases.run.id", runId);
      span.recordError(error);
      throw error;
    } finally {
      span.end();
    }
  }
}

/**
 * Wrap an auditor in the audit-lane telemetry. Returns the inner auditor
 * unchanged when `telemetry` is absent (shell / unit paths). Instruments are
 * created at construction, so the composition root MUST build this after
 * `observability.start()` (ADR-0021 ordering).
 */
export function createTelemetryAuditor(
  inner: TelemetryAuditor,
  telemetry: Telemetry | undefined
): TelemetryAuditor {
  return telemetry === undefined ? inner : new TelemetryAuditorImpl(inner, telemetry);
}
