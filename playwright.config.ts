import { defineConfig } from "@playwright/test";

/**
 * CASES browser E2E (Slice 1).
 *
 * `testDir` is the fix for the pre-G6 crash: without a config, `playwright test`
 * falls back to a repo-wide default test glob and swallows the Vitest files
 * (they import `describe` from `vitest`, which is undefined under Playwright).
 *
 * The web app (Vite, :8421) proxies `/api` + `/healthz` to the control plane
 * (:8420); driving :8421 therefore exercises the real full stack — browser →
 * proxy → control plane → event journal → inference (:8090). `webServer` reuses
 * an already-running stack (local dev) or brings one up from cold (`pnpm dev`)
 * when the ports are free (CI). The live-prompt test needs the LLM on :8090, so
 * `test:e2e` is a live gate (it sits in `check:all`, not the core `check`).
 */
const BASE_URL = "http://127.0.0.1:8421";

export default defineConfig({
  testDir: "./e2e",
  // A real LLM run can take tens of seconds; leave headroom per test.
  timeout: 120_000,
  expect: { timeout: 20_000 },
  // All runs share one durable journal — serialize so a test's run can't
  // interfere with a sibling's "newest run" replay.
  fullyParallel: false,
  workers: 1,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure"
  },
  webServer: {
    command: "pnpm dev",
    url: BASE_URL,
    // Reuse the running stack when the port is already served (local dev);
    // otherwise Playwright starts `pnpm dev` from cold (CI runners are fresh).
    reuseExistingServer: true,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe"
  }
});
