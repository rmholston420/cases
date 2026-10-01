/**
 * Runs pane (task 8.4): live run history + new-run form.
 *
 * List items show id + status + model + request time; the selected run
 * is highlighted. The new-run form posts through the shared runs API and
 * selects the created run (the conversation pane picks it up in 8.5).
 */
import { useState, type FormEvent } from "react";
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

function NewRunForm() {
  const { createRun } = useRuns();
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = prompt.trim();
    if (text === "" || busy) return;
    setBusy(true);
    setError(null);
    try {
      await createRun({ userPrompt: text });
      setPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Run could not be created.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="newrun" onSubmit={(e) => void submit(e)}>
      <label className="newrun-label" htmlFor="newrun-prompt">
        New run
      </label>
      <textarea
        id="newrun-prompt"
        className="newrun-input"
        rows={3}
        placeholder="Prompt the agent…"
        value={prompt}
        disabled={busy}
        onChange={(e) => setPrompt(e.target.value)}
      />
      <button type="submit" className="btn btn--primary" disabled={busy || prompt.trim() === ""}>
        {busy ? "Submitting…" : "Run"}
      </button>
      {error !== null && (
        <p className="newrun-error" role="alert">
          {error}
        </p>
      )}
    </form>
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
  const { runs, runsLoading, runsError, selectRun } = useRuns();

  return (
    <section className="pane pane-runs" aria-label="Runs">
      <header className="pane-head">
        <h2>Runs</h2>
        <button type="button" className="btn" onClick={() => selectRun(null)}>
          Clear
        </button>
      </header>
      <NewRunForm />
      <div className="runlist">
        {runsLoading && runs === undefined && <p className="dim">Loading runs…</p>}
        {runsError !== null && (
          <p className="runlist-error" role="alert">
            {runsError.message}
          </p>
        )}
        {runs !== undefined && runs.length === 0 && (
          <p className="dim">No runs yet — send a prompt above.</p>
        )}
        {runs !== undefined && runs.map((run) => <RunItem key={run.id} run={run} />)}
      </div>
    </section>
  );
}
