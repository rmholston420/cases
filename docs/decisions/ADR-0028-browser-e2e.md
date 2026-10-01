# ADR-0028: Browser E2E — the missing Playwright config + the Slice 1 browser workflow (G6)

**Status:** Accepted
**Date:** 2026-10-01
**Deciders:** Charles (implementation), Lama (live tests over mocks — the E2E runs a
real Chromium against the real full stack, never a stubbed one).
**Related:** ADR-0027 (G5 live smoke — the HTTP-level sibling of this test),
ADR-0005 (AG-UI SSE transport — what the browser renders), ADR-0006 (the llama.cpp
adapter the live-prompt test ultimately reaches through the proxy).

## Context

`pnpm test:e2e` was declared in `package.json` and the spec names Playwright as the
browser-test layer (§Required commands L1553; §Browser tests L1511–1527; "No slice is
complete without its browser workflow" L1582), and `@playwright/test` was already a
root devDependency — but there was **no `playwright.config.ts` and no specs**, so
`pnpm test:e2e` crashed:

```
playwright test
TypeError: Cannot read properties of undefined (reading 'config')
   at apps/control-plane/tests/contract/openapi.test.ts:52
```

Without a config, Playwright falls back to a repo-wide default test glob and
**swallows the Vitest files** — `openapi.test.ts` imports `describe` from `vitest`,
which is undefined under the Playwright runner, so the first collected file throws at
collection time. (Spec L407 already shows `playwright.config.ts` at the repo root.)

The Slice 1 canonical E2E (spec L885–897) is: prompt in the browser → authorize →
stream → render → cancel → reload → replay. The G5 live smoke covers
prompt→stream→terminal→replay over **HTTP**; the integration suite covers the same
in-process. Neither covers the **browser** layer — the one the spec says makes a
slice incomplete without.

## Decision

`playwright.config.ts` at the repo root (spec L407) + a single spec file
`e2e/cases.spec.ts` covering the Slice 1 core browser workflow:

1. **System page** — wordmark, control plane reachable through the Vite proxy
   (`sysdot--ok`, never `--err`), default dark theme (`data-theme` on `<html>`),
   composer focused on first load (spec UX: "the primary action is obvious").
2. **Theme toggle + persistence** — flips `data-theme` and a reload restores it
   (the preference is read back from `localStorage` on mount).
3. **Runs list + selection (replay)** — an existing durable run renders
   most-recent-first, selecting it highlights `aria-current` and replays the stored
   run to a terminal phase.
4. **Live prompt → stream → render → replay after reload** — the canonical Slice 1
   E2E in a browser: submit a short prompt, wait for the assistant message and the
   terminal phase, capture the text, **reload**, re-select the newest run, and assert
   the replayed text is byte-identical (spec L885, L897).

Key properties:

- **Drives the real stack.** The web app (Vite, :8421) proxies `/api` + `/healthz`
  to the control plane (:8420); driving :8421 exercises browser → proxy → control
  plane → event journal → inference (:8090) end to end. Test 4 really calls the
  LLM (measured ~5 s).
- **`webServer: { command: "pnpm dev", reuseExistingServer: true }`** — locally it
  reuses the already-running stack (no port fights, no double-start); on a fresh CI
  runner the ports are free so Playwright brings the stack up from cold via
  `pnpm dev` (the G5 dev-server orchestrator). `test:e2e` is therefore a **live
  gate**: it sits in `check:all`, not the core `check`, because test 4 needs a
  reachable LLM on :8090 (mirroring `test:live`'s gate).
- **`testDir: "./e2e"`** is the crash fix — Playwright no longer globs the Vitest
  files.
- **`fullyParallel: false, workers: 1`** — all tests share one durable journal;
  serializing keeps a test's new run from colliding with a sibling's "newest run"
  replay assertion.
- **Generous timeouts, no speed threshold** (spec: "records timing without asserting
  a fragile speed threshold") — 120 s test timeout, 60–120 s waits around the real
  LLM call.

Typecheck wiring: a dedicated `tsconfig.e2e.json` (browser `lib`: ES2024 + DOM +
DOM.Iterable) rather than adding DOM to `tsconfig.scripts.json` — `playwright-core`'s
`.d.ts` references DOM globals (`Node`, `HTMLElement`, `SVGElement`), and the base
config is `skipLibCheck: false`; adding `DOM` to the Node-focused scripts config
would clash with `@types/node`'s `fetch`/`Response` globals used by `scripts/` and
`evals/`. The root `pnpm typecheck` gained `tsc -p tsconfig.e2e.json --noEmit` as a
second step.

## Alternatives considered

- **Declare the G5 live smoke + integration suite as "sufficient" E2E evidence** (the
  DoD register's fallback). Rejected — the spec explicitly names Playwright as the
  browser-test layer and the browser is the layer both skip; the config crash is a
  one-file fix, and a real 4-test browser suite costs little while closing the only
  uncovered layer.
- **Full §Browser tests matrix** (3 viewports × light/dark, reduced motion,
  keyboard-only, focus restoration, network loss/reconnect). Deferred — that is the
  Slice 2 accessibility/performance surface (G8 docs/limitations + Slice 2
  recommendations), not Slice 1 DoD. The config and harness make it additive later.
- **Mock the control plane with a Playwright `route.fulfill`.** Rejected per the
  standing rule (live over mocks): the point of this layer is the real proxy →
  journal → LLM path, which a mock would erase.

## Consequences

- `pnpm test:e2e` runs 4 real browser tests instead of crashing; the first
  `check:all` in CI also requires `playwright install chromium` (one-time, ~300 MB;
  browsers are not committed).
- `pnpm typecheck` now typechecks the E2E code (separate browser-lib project).
- The E2E is a live gate (`check:all`), consistent with `test:live`.
- **Live proof (real Chromium 153, real stack, real LLM):** 4/4 passed in 6.5 s —
  system page, theme toggle + reload persistence, run replay, and the full
  prompt→stream→render→**reload→replay** with byte-identical assistant text (5.0 s,
  qwen3.8-27b-code).
- Gate green: 206 tests / 32 files (unit+contract+integration), depcruise 0,
  eslint 0, tsc clean (both projects), E2E 4/4, prettier clean.
