/**
 * CASES web GUI entry (Phase 8).
 *
 * Task 8.1: product identity, theme toggle, layout skeleton.
 * Task 8.4: live runs pane (history + new run) over the shared runs
 * state. Tasks 8.5–8.6 fill the conversation and evidence panes.
 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./lib/api.js";
import { RunsProvider } from "./lib/runs-context.js";
import { ConversationPane } from "./components/ConversationPane.js";
import { EvidencePane } from "./components/EvidencePane.js";
import { RunsPane } from "./components/RunsPane.js";
import "./styles/app.css";

const THEME_KEY = "cases.theme";

type Theme = "dark" | "light";

function readTheme(): Theme {
  const stored = globalThis.localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  return "dark"; // dark is the default
}

function Header() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  const health = useQuery({
    queryKey: ["health"],
    queryFn: api.health,
    refetchInterval: 5_000,
    retry: 0
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    globalThis.localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  const planeDown = health.isError || health.data?.status !== "ok";
  // Spec required state "Application booting": first health probe pending.
  const booting = health.isPending && !planeDown;

  return (
    <header className="app-header">
      <span className="app-wordmark">CASES</span>
      <span className="app-descriptor">Cybernetic Autonomous Software Engineering System</span>
      {booting ? (
        <span className="sysdot sysdot--boot" title="Contacting control plane…" />
      ) : (
        <span
          className={`sysdot ${planeDown ? "sysdot--err" : "sysdot--ok"}`}
          title={planeDown ? "Control plane unreachable" : "Control plane reachable"}
        />
      )}
      {booting && <span className="sysstatus sysstatus--boot">Connecting…</span>}
      {planeDown && <span className="sysstatus sysstatus--err">Control plane unreachable</span>}
      <span className="app-spacer" />
      <button
        type="button"
        className="btn"
        onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
      >
        {theme === "dark" ? "Light" : "Dark"}
      </button>
    </header>
  );
}

function Panes() {
  return (
    <main className="app-main">
      <RunsPane />

      <ConversationPane />

      <EvidencePane />
    </main>
  );
}

export function App() {
  return (
    <div className="app">
      <Header />
      <RunsProvider>
        <Panes />
      </RunsProvider>
    </div>
  );
}
