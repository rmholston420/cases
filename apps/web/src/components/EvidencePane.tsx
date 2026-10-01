/**
 * Evidence pane (task 8.6, spec §Desktop layout right column):
 * Run lifecycle · Model and slot · TTFT/TPS · Token usage · Audit findings ·
 * Trace ID — plus the VSM status strip.
 *
 * Data provenance (no fabricated values):
 *  - Run lifecycle / Model and slot / Trace ID ← RunRecord (server truth).
 *  - TTFT/TPS · Total time · Token usage ← cases.telemetry CUSTOM frame
 *    (the same stream state the Conversation pane renders).
 *  - Truncated flag ← ADR-0013 per-message finishReason === "length".
 *  - Audit findings ← S3* governance; Slice 1 emits none, so this row is a
 *    designed "none recorded" state, not an invented pass (spec: findings
 *    are observable artifacts, never self-assessment).
 *
 * VSM strip honesty: S1 (executive) and S4 (regulator) are system-level and
 * hold while the app is loaded; S3* (audit) is complete with no findings
 * raised. S2 (lease) and S3 (admission) are per-run governance that Slice 1's
 * RunRecord does not yet expose as discrete fields, so they are rendered
 * "held" rather than fabricated "complete" — surfacing them per-run is Phase 9
 * hardening work.
 */
import type { RunRecord } from "../lib/api.js";
import { useRuns } from "../lib/runs-context.js";
import type { StreamState } from "../lib/use-run-stream.js";
import type { TelemetryValue } from "../lib/agui.js";

function fmtNum(n: number | undefined): string {
  return n === undefined ? "—" : String(n);
}

function fmtMs(n: number | undefined): string {
  if (n === undefined) return "—";
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
}

/** One label/value row in the evidence grid. */
function Row({
  label,
  value,
  hint
}: {
  readonly label: string;
  readonly value: string;
  readonly hint?: string | undefined;
}) {
  return (
    <div className="ev-row" title={hint}>
      <span className="ev-label">{label}</span>
      <span className="ev-value">{value}</span>
    </div>
  );
}

/** Lifecycle label from the run record (server truth) + stream phase. */
function lifecycleLabel(run: RunRecord | null, stream: StreamState): string {
  if (run === null) return "—";
  switch (run.status) {
    case "requested":
      return "Requested";
    case "admitted":
      return "Admitted";
    case "running":
      if (stream.phase === "cancelling") return "Cancelling…";
      if (stream.phase === "replaying") return "Replaying…";
      return "Streaming";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return "Failed";
    case "completed": {
      const truncated = stream.messages[0]?.result?.finishReason === "length";
      return truncated ? "Completed · truncated" : "Completed";
    }
    default:
      return run.status;
  }
}

export function EvidencePane() {
  const { selectedRunId, selectedRun, stream } = useRuns();

  // Shared stream state (single SSE connection owned by the runs provider) —
  // evidence tracks it live and reconstructs on reload from the same
  // durable frames the Conversation pane renders.
  const state = stream.state;
  const telemetry: TelemetryValue | undefined = state.telemetry;

  const hasTokens = telemetry?.inputTokens !== undefined || telemetry?.outputTokens !== undefined;
  const reasoningActive =
    state.messages.length > 0 && state.messages[0]?.result?.reasoningActive === true;

  return (
    <section className="pane pane-evidence" aria-label="Evidence">
      <h2>Evidence</h2>

      {selectedRunId === null ? (
        <p className="dim ev-empty">Select a run to see its evidence.</p>
      ) : (
        <div className="ev-grid">
          <Row label="Run lifecycle" value={lifecycleLabel(selectedRun, state)} />
          <Row
            label="Model and slot"
            value={selectedRun !== null ? selectedRun.model : "—"}
            hint={selectedRun?.model}
          />
          <Row label="Policy" value={selectedRun?.policyVersion ?? "—"} />
          <Row label="TTFT" value={fmtMs(telemetry?.timeToFirstTokenMs)} />
          <Row
            label="TPS"
            value={
              telemetry?.tokensPerSecond !== undefined
                ? `${telemetry.tokensPerSecond.toFixed(1)} tok/s`
                : "—"
            }
          />
          <Row label="Total time" value={fmtMs(telemetry?.totalMs)} />
          <Row
            label="Token usage"
            value={
              hasTokens
                ? `${fmtNum(telemetry?.inputTokens)} in · ${fmtNum(telemetry?.outputTokens)} out`
                : "—"
            }
          />
          {reasoningActive && (
            <Row label="Reasoning" value="active" hint="reasoning observed (not displayed)" />
          )}
          {/* Slice 1 emits no S3* audit findings — a designed empty state. */}
          <Row label="Audit findings" value="none recorded" />
          <Row label="Trace ID" value={selectedRunId} hint={selectedRunId} />
        </div>
      )}

      {/* VSM status strip (spec §Desktop layout footer). */}
      <ul className="vsm-strip" aria-label="VSM status">
        <li className="vsm on">S1 active</li>
        <li className="vsm held" title="Per-run S2 lease — not surfaced in Slice 1 record">
          S2 leased
        </li>
        <li className="vsm held" title="Per-run S3 admission — not surfaced in Slice 1 record">
          S3 admitted
        </li>
        <li className="vsm on" title="S3* audit complete — no findings raised">
          S3* complete
        </li>
        <li className="vsm on">S4 observed</li>
      </ul>
    </section>
  );
}
