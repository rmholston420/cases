/**
 * Conversation pane (task 8.5, spec §Desktop layout middle column):
 * user prompt → streaming response → prompt composer → Run/Cancel.
 *
 * The composer is the primary action (spec UX: "the primary action is
 * obvious"). Submitting creates a run through the shared runs state;
 * the selected run's AG-UI frames stream in via the slice-local reducer
 * (live or replayed — one code path, spec §Replay).
 *
 * Rendering safety (spec): model output is untrusted — rendered as
 * plain text (React escapes by default), never as HTML, no raw stack
 * traces (errors are problem-detail messages only).
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRuns } from "../lib/runs-context.js";
import { useRunStream, type StreamPhase } from "../lib/use-run-stream.js";
import type { StreamMessage } from "../lib/use-run-stream.js";

const PHASE_LABEL: Record<StreamPhase, string> = {
  idle: "Awaiting first event…",
  replaying: "Replaying stored run…",
  streaming: "Streaming…",
  cancelling: "Cancelling…",
  completed: "Completed",
  cancelled: "Cancelled",
  failed: "Failed",
  error: "Stream error"
};

function MessageBody({ message }: { readonly message: StreamMessage }) {
  return (
    <div className="msg msg--assistant">
      <span className="msg-role">Agent</span>
      <pre className="msg-content mono">{message.content}</pre>
      {message.result?.finishReason === "length" && (
        <span className="msg-flag msg-flag--truncated">Truncated by output limit</span>
      )}
    </div>
  );
}

/** Streaming cursor: shown after the live (incomplete) last message. */
function Cursor() {
  return <span className="stream-cursor" aria-hidden />;
}

export function ConversationPane() {
  const { selectedRunId, selectedRun, createRun, selectRun } = useRuns();

  // Replay hint: true when the run was already terminal at selection
  // (reload reconstruction), false for a run created/selected live.
  const terminal =
    selectedRun !== null &&
    (selectedRun.status === "completed" ||
      selectedRun.status === "cancelled" ||
      selectedRun.status === "failed");
  const { state, active, requestCancel } = useRunStream(selectedRunId, terminal);

  const [prompt, setPrompt] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);

  // Keep the streaming tail in view while the response grows.
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [state.messages]);

  // When no run is selected (initial load or “+ New run”), the composer is
  // the primary action — put the keyboard there (spec UX).
  useEffect(() => {
    if (selectedRunId === null) composerRef.current?.focus();
  }, [selectedRunId, composerRef]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const text = prompt.trim();
    if (text === "" || creating) return;
    setCreating(true);
    setCreateError(null);
    try {
      await createRun({ userPrompt: text });
      setPrompt("");
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "Run could not be created.");
    } finally {
      setCreating(false);
    }
  };

  // Empty state: no run selected (spec required state: "Empty run history").
  if (selectedRunId === null) {
    return (
      <section className="pane pane-conversation" aria-label="Conversation">
        <h2>Conversation</h2>
        <div className="conv-body" ref={scrollRef}>
          <p className="dim">
            No run selected. Send a prompt below, or pick a run from the Runs pane.
          </p>
        </div>
        <Composer
          composerRef={composerRef}
          prompt={prompt}
          setPrompt={setPrompt}
          creating={creating}
          createError={createError}
          submit={submit}
          disabled={false}
        />
      </section>
    );
  }

  const live =
    active && state.messages.length > 0 && !state.messages[state.messages.length - 1]?.completed;

  return (
    <section className="pane pane-conversation" aria-label="Conversation">
      <header className="pane-head">
        <h2>
          Conversation{" "}
          <span className={`conv-phase conv-phase--${state.phase}`}>
            {PHASE_LABEL[state.phase]}
          </span>
        </h2>
        {active && (
          <button type="button" className="btn btn--danger" onClick={requestCancel}>
            Cancel
          </button>
        )}
      </header>

      <div className="conv-body" ref={scrollRef}>
        {state.userPrompt !== undefined && (
          <div className="msg msg--user">
            <span className="msg-role">You</span>
            <pre className="msg-content">{state.userPrompt}</pre>
          </div>
        )}

        {state.messages.length === 0 &&
          state.phase !== "idle" &&
          state.userPrompt === undefined && <p className="dim">Waiting for the run to start…</p>}

        {state.messages.map((m) => (
          <MessageBody key={m.messageId} message={m} />
        ))}
        {live && <Cursor />}

        {state.phase === "failed" && (
          <p className="conv-error" role="alert">
            Run failed: {state.errorMessage ?? "unknown error"}
          </p>
        )}
        {state.phase === "error" && (
          <p className="conv-error" role="alert">
            {state.errorMessage ?? "The control plane could not be reached."}
          </p>
        )}
        {state.phase === "cancelled" && <p className="conv-note">Run cancelled.</p>}
      </div>

      <Composer
        composerRef={composerRef}
        prompt={prompt}
        setPrompt={setPrompt}
        creating={creating}
        createError={createError}
        submit={submit}
        disabled={active}
      />
      <p className="conv-hint dim">
        {active ? "Run in progress — composer disabled until it finishes." : "Enter to run."}{" "}
        <button type="button" className="link" onClick={() => selectRun(null)}>
          Back to history
        </button>
      </p>
    </section>
  );
}

interface ComposerProps {
  readonly composerRef: React.RefObject<HTMLTextAreaElement | null>;
  readonly prompt: string;
  readonly setPrompt: (v: string) => void;
  readonly creating: boolean;
  readonly createError: string | null;
  readonly submit: (e: FormEvent) => void;
  readonly disabled: boolean;
}

function Composer(p: ComposerProps) {
  return (
    <form className="composer" onSubmit={(e) => void p.submit(e)}>
      <label className="sr-only" htmlFor="composer">
        Prompt the agent
      </label>
      <textarea
        id="composer"
        ref={p.composerRef}
        className="composer-input"
        rows={3}
        placeholder="Prompt the agent…"
        value={p.prompt}
        disabled={p.disabled || p.creating}
        onChange={(e) => p.setPrompt(e.target.value)}
      />
      <div className="composer-row">
        <button
          type="submit"
          className="btn btn--primary"
          disabled={p.disabled || p.creating || p.prompt.trim() === ""}
        >
          {p.creating ? "Submitting…" : "Run"}
        </button>
      </div>
      {p.createError !== null && (
        <p className="newrun-error" role="alert">
          {p.createError}
        </p>
      )}
    </form>
  );
}
