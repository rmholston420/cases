# CASES Slice 1 — Accessibility Report

**Generated:** 2026-10-01
**Method:** Static source audit of the full web UI surface — `apps/web/index.html`,
`src/main.tsx`, `src/App.tsx`, `src/components/{RunsPane,ConversationPane,EvidencePane}.tsx`,
and the styles. (No automated a11y tool is wired into the gate yet — see
[Known limitations](./known-limitations.md) §a11y and [Slice 2 recommendations](./slice-2-recommendations.md).)

The app is a three-pane desktop GUI (Runs · Conversation · Evidence) plus a header.
The audit is a per-control checklist of what the source actually does.

---

## Strengths (verified in source)

| Area               | What the source does                                                                                                                                  | Location                               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Document language  | `<html lang="en">`                                                                                                                                    | `index.html:2`                         |
| Viewport           | `width=device-width, initial-scale=1.0, viewport-fit=cover`                                                                                           | `index.html:5`                         |
| Color scheme       | `color-scheme: dark light` (system-aware)                                                                                                             | `index.html:6`                         |
| Page title         | Descriptive `<title>CASES — Cybernetic…`                                                                                                              | `index.html:7`                         |
| Landmarks          | `<header>`, `<main>`, and each pane is a `<section aria-label>` ("Runs", "Conversation", "Evidence")                                                  | `App.tsx`, panes                       |
| Heading order      | One `h2` per pane; no skipped levels                                                                                                                  | panes                                  |
| Form label         | The composer textarea has a programmatic label (`<label class="sr-only" htmlFor="composer">Prompt the agent</label>`) — not placeholder-only          | `ConversationPane.tsx:188`             |
| Live-region alerts | All error states use `role="alert"`: create-error, stream-error, run-failed, runs-list-error                                                          | `ConversationPane.tsx`, `RunsPane.tsx` |
| Current selection  | The selected run item carries `aria-current="true"`                                                                                                   | `RunsPane.tsx:47`                      |
| Decorative hide    | The streaming cursor is `aria-hidden` (decorative, not read)                                                                                          | `ConversationPane.tsx:43`              |
| Status text        | Health/system status and phase are **text**, not color-only (e.g. "Control plane unreachable", "Streaming…"), so state is not conveyed by color alone | `App.tsx`, `ConversationPane.tsx`      |
| Untrusted output   | Model output rendered as escaped text (`<pre>`), never `dangerouslySetInnerHTML`                                                                      | `ConversationPane.tsx:33`              |

Controls are real `<button type="button">`/`type="submit">` (keyboard-focusable
by default) and the composer is a `<form>` with native submit — Enter-to-run works
without a custom handler. The runs list is a set of buttons (not a custom
listbox), so it is reachable by Tab and activated by Enter/Space natively.

---

## Gaps and residuals (honest, for Slice 2)

These are not defects in the "broken" sense — the app is usable with a keyboard
and a screen reader — but they are the places an automated a11y gate would flag:

| Gap                                            | Detail                                                                                                                                                                                                                                                                                     | Severity         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| No `role="log"` on the streaming region        | The growing conversation body (`<div class="conv-body">`) is live-updating content but has no `aria-live`/`role="log"`, so screen readers do not announce new tokens as they stream. (Arguably desirable to _not_ announce token-by-token — a deliberate design choice, but undocumented.) | Low              |
| Theme toggle lacks `aria-pressed`              | The Dark/Light button toggles state but has no `aria-pressed`, so its on/off state is only conveyed by its visible label text ("Light"/"Dark").                                                                                                                                            | Low              |
| System status dots are decorative `title`-only | The `sysdot` spans convey state via `title` tooltip + adjacent text; the text is present, but the dot itself is a bare `<span>` with a `title` that some AT ignore. The adjacent `.sysstatus` text carries the real message, so it is not color/icon-only.                                 | Low              |
| No explicit focus-management on pane switch    | Selecting a run moves visual state but does not move DOM focus; keyboard users must Tab to the composer. No skip-link (single view, so low impact).                                                                                                                                        | Low              |
| No automated a11y gate                         | No `eslint-plugin-jsx-a11y` / `axe-core` in CI, so the above is only human-checked.                                                                                                                                                                                                        | Medium (process) |

---

## Verdict

The UI meets a solid baseline: correct document language, semantic landmarks,
real form controls with a programmatic label, `role="alert"` on every error
path, `aria-current` on selection, and state communicated in text rather than
color alone. The residuals are low-severity polish (live-region for streaming,
`aria-pressed` on the theme toggle) plus the absence of an automated gate — the
latter is the highest-ROI Slice 2 item, because it converts this manual audit
into a build leg that can't regress.
