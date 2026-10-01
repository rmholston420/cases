/**
 * Runs pane (task 8.4/8.5, spec §Desktop layout left column):
 * "+ New run" + recent runs + per-run status.
 *
 * "+ New run" clears the selection so the Conversation pane shows the
 * composer (the spec places the composer in the middle column). List
 * items show id + status + model + request time; the selected run is
 * highlighted.
 */
import type { RunRecord } from "../lib/api.js";
import { useRuns } from "../lib/runs-context.js";

const STATUS_LABEL: Record<RunRecord["status"], string> = {
  requested: "Requested",
  admitted: "Admitted",
  running: "Running",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed"
};

function formatWhen(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function NewRunButton() {
  const { selectRun } = useRuns();
  // The composer lives in the Conversation pane (spec layout): a new run
  // clears the selection, which surfaces the composer and focuses it.
  return (
    <button type="button" className="btn btn--primary newrun-btn" onClick={() => selectRun(null)}>
      + New run
    </button>
  );
}

function RunItem({ run }: { readonly run: RunRecord }) {
  const { selectedRunId, selectRun } = useRuns();
  const selected = selectedRunId === run.id;
  return (
    <button
      type="button"
      className={`runitem ${selected ? "runitem--selected" : ""}`}
      onClick={() => selectRun(run.id)}
      aria-current={selected ? "true" : undefined}
    >
      <span className={`runitem-status runitem-status--${run.status}`}>
        {STATUS_LABEL[run.status]}
      </span>
      <span className="runitem-id mono">{run.id.slice(0, 8)}</span>
      <span className="runitem-meta">
        {run.model} · {formatWhen(run.requestedAt)}
      </span>
    </button>
  );
}

export function RunsPane() {
  const { runs, runsLoading, runsError } = useRuns();

  return (
    <section className="pane pane-runs" aria-label="Runs">
      <h2>Runs</h2>
      <NewRunButton />
      <div className="runlist">
        {runsLoading && runs === undefined && <p className="dim">Loading runs…</p>}
        {runsError !== null && (
          <p className="runlist-error" role="alert">
            {runsError.message}
          </p>
        )}
        {runs !== undefined && runs.length === 0 && (
          <p className="dim">No runs yet — start one with “New run”.</p>
        )}
        {runs !== undefined && runs.map((run) => <RunItem key={run.id} run={run} />)}
      </div>
    </section>
  );
}
