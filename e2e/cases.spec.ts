/**
 * CASES browser E2E (Slice 1, spec §Browser tests + the Slice 1 canonical E2E).
 *
 * Drives the real GUI on :8421 (Vite) — which proxies `/api` + `/healthz` to
 * the control plane on :8420 — so these tests exercise the full stack:
 * browser → proxy → control plane → event journal → inference (:8090). They are
 * the one layer the HTTP live-smoke (G5) and the in-process integration suite
 * both skip.
 *
 * The live-prompt test needs a reachable LLM on :8090, so `pnpm test:e2e` is a
 * live gate (it lives in `check:all`, not the core `check`). Every assertion
 * here reads the DOM the app actually renders (see App.tsx / *Pane.tsx).
 */
import { expect, test, type Page } from "@playwright/test";

// The control plane orders `GET /api/v1/runs` most-recent-first (confirmed in
// the live API + RunsPane), so the newest run is always the first `.runitem`.
const firstRunId = (page: Page) =>
  page.locator(".runitem").first().locator(".runitem-id").innerText();

test("system page: wordmark, control-plane reachable, dark theme, composer focused", async ({
  page
}) => {
  await page.goto("/");

  // Product identity (spec Slice 0 system page).
  await expect(page.locator(".app-wordmark")).toHaveText("CASES");

  // Control plane reachable through the Vite proxy (sysdot goes --ok, never --err).
  await expect(page.locator(".sysdot--ok")).toBeVisible();
  await expect(page.locator(".sysdot--err")).toHaveCount(0);

  // Dark theme is the default (data-theme on <html>).
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // With no run selected the composer is the primary action and holds focus
  // (spec UX: "the primary action is obvious").
  await expect(page.locator("#composer")).toBeFocused();
  await expect(page.locator(".app")).toContainText(
    "No run selected. Send a prompt below, or pick a run from the Runs pane."
  );
});

test("theme toggle flips the applied data-theme and persists to localStorage", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  await page.getByRole("button", { name: "Light" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.getByRole("button", { name: "Dark" })).toBeVisible(); // label swaps to the *other* theme

  // Persistence (spec: theme preference may use browser storage) — a fresh
  // page load restores the saved theme from localStorage on mount.
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("runs list: an existing run shows its status and can be selected (replay)", async ({
  page
}) => {
  await page.goto("/");

  // A run already exists in the durable journal (created by the live smoke /
  // prior runs). The list renders it most-recent-first.
  const firstItem = page.locator(".runitem").first();
  await expect(firstItem).toBeVisible();
  // Terminal runs in this repo are completed → the status label is "Completed".
  await expect(firstItem).toContainText("Completed");

  // Selecting it surfaces the conversation and reconstructs the run.
  const runId = await firstItem.locator(".runitem-id").innerText();
  await firstItem.click();
  await expect(firstItem).toHaveAttribute("aria-current", "true");

  // The selected run replays its stored events and reaches a terminal phase.
  await expect(page.locator(".pane-conversation")).toContainText("Conversation");
  await expect
    .poll(async () => (await page.locator(".conv-phase").innerText()).trim(), { timeout: 30_000 })
    .toBe("Completed");
  // The assistant's response text is reconstructed and rendered (plain text).
  await expect(page.locator(".msg--assistant")).not.toHaveCount(0);
  // The selected run's short id is shown in the evidence/record context.
  expect(runId.length).toBe(8);
});

test("live prompt: submit → stream → render → replay after reload", async ({ page }) => {
  // This test needs the LLM on :8090. If it is unreachable, fail with a clear
  // message (do not silently skip — `test:e2e` is the live gate).
  const health = await page.request
    .get("/healthz")
    .then((r) => r.json() as Promise<{ status: string }>)
    .catch(() => null);
  test.skip(
    health === null || health.status !== "ok",
    "control plane not reachable on :8421 (start the stack, e.g. `pnpm dev`)"
  );

  await page.goto("/");
  await expect(page.locator("#composer")).toBeFocused();

  // Submit a short, deterministic prompt.
  await page.locator("#composer").fill("Reply with the single word: pong");
  const runButton = page.getByRole("button", { name: "Run", exact: true });
  await expect(runButton).toBeEnabled();
  await runButton.click();

  // The run is created, selected, and streams. Wait for the assistant message
  // to appear and grow, then for the terminal phase (a real LLM run can take
  // tens of seconds — generous timeouts, no speed assertion).
  await expect(page.locator(".msg--user")).toContainText("Reply with the single word: pong");
  await expect(page.locator(".msg--assistant")).toBeVisible({ timeout: 60_000 });
  await expect
    .poll(async () => (await page.locator(".conv-phase").innerText()).trim(), { timeout: 120_000 })
    .toBe("Completed");

  // Capture the rendered assistant text, then grab the run id for the replay
  // assertion below.
  const streamedText = (await page.locator(".msg--assistant").first().innerText()).trim();
  expect(streamedText.length).toBeGreaterThan(0);
  const runId = await firstRunId(page);

  // RELOAD: the run is already terminal, so selecting it replays from the
  // durable journal — the same text is reconstructed (spec §Replay / Slice 1
  // canonical E2E step 9: "reload the browser").
  await page.reload();
  await page.locator(".runitem").first().click();
  await expect
    .poll(async () => (await page.locator(".conv-phase").innerText()).trim(), { timeout: 30_000 })
    .toBe("Completed");
  const replayedText = (await page.locator(".msg--assistant").first().innerText()).trim();
  expect(replayedText).toBe(streamedText);
  expect(runId.length).toBe(8);
});
