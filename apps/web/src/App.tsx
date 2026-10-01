/**
 * CASES web GUI entry (Phase 8 scaffold).
 *
 * Task 8.1 is a smoke shell: product identity, theme toggle, and the
 * layout skeleton. Tasks 8.3–8.7 fill the panes with live data.
 */
import { useEffect, useState } from "react";
import "./app.css";

const THEME_KEY = "cases.theme";

type Theme = "dark" | "light";

function readTheme(): Theme {
  const stored = globalThis.localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  return "dark"; // dark is the default
}

export function App() {
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    globalThis.localStorage.setItem(THEME_KEY, theme);
  }, [theme]);

  return (
    <div className="app">
      <header className="app-header">
        <span className="app-wordmark">CASES</span>
        <span className="app-descriptor">Cybernetic Autonomous Software Engineering System</span>
        <span className="app-spacer" />
        <button
          type="button"
          className="btn"
          onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
        >
          {theme === "dark" ? "Light" : "Dark"}
        </button>
      </header>

      <main className="app-main">
        <section className="pane pane-runs" aria-label="Runs">
          <h2>Runs</h2>
          <p className="dim">Wired in task 8.7 (run history + new run).</p>
        </section>

        <section className="pane pane-conversation" aria-label="Conversation">
          <h2>Conversation</h2>
          <p className="dim">Wired in task 8.5 (composer + streamed response).</p>
        </section>

        <section className="pane pane-evidence" aria-label="Evidence">
          <h2>Evidence</h2>
          <p className="dim">Wired in task 8.6 (lifecycle, model, timing, usage).</p>
        </section>
      </main>
    </div>
  );
}
