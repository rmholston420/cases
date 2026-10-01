/**
 * CASES development server (spec §Port allocation: control plane 8420 + Vite
 * dev server 8421; both loopback-only).
 *
 * `pnpm dev` runs the two Slice 1 processes together:
 *   1. control plane — `node --import tsx apps/control-plane/src/start.ts`
 *      (the Fastify shell on 8420, journal + inference + telemetry).
 *   2. web GUI — `pnpm --filter cases-web run dev` (Vite on 8421, proxying
 *      /api and /healthz to 8420 so the browser never talks to 8090 directly).
 *
 * Behavior:
 *  - Both children's stdout/stderr are streamed to the terminal, prefixed
 *    `[api]` / `[web]`, so a single `pnpm dev` gives an interleaved log.
 *  - Ctrl-C (SIGINT) or SIGTERM shuts BOTH down cleanly: SIGTERM to each, a
 *    bounded grace wait, then SIGKILL of any stragglers.
 *  - Exit code: 0 only if both children exit 0 (or are stopped by our own
 *    signal handling); otherwise the first non-zero child exit code.
 *
 * The port manifest (var/config/ports.json) governs the actual ports: run
 * `pnpm ports:allocate` on a fresh machine first. CASES never silently moves
 * ports after startup (spec §Port allocation 6-7).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

interface ManagedProcess {
  readonly tag: string;
  readonly child: ChildProcess;
}

function prefixLine(tag: string, line: string): string {
  return `[${tag}] ${line}`;
}

/** Stream a child's stdout/stderr to ours, one prefixed line at a time. */
function pipePrefixed(child: ChildProcess, tag: string): void {
  for (const [stream, name] of [
    [child.stdout, "stdout"],
    [child.stderr, "stderr"]
  ] as const) {
    if (stream === null) continue;
    let buffer = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      buffer += chunk;
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const part of parts) {
        if (part.length > 0) {
          (name === "stdout" ? console.log : console.error)(prefixLine(tag, part));
        }
      }
    });
    stream.on("close", () => {
      if (buffer.length > 0) {
        (name === "stdout" ? console.log : console.error)(prefixLine(tag, buffer));
      }
    });
  }
}

function start(tag: string, cmd: string, args: string[]): ManagedProcess {
  const child = spawn(cmd, args, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: process.env
  });
  child.on("error", (err: Error) => {
    console.error(prefixLine(tag, `failed to start: ${err.message}`));
  });
  pipePrefixed(child, tag);
  return { tag, child };
}

async function stopAll(procs: ManagedProcess[]): Promise<void> {
  for (const { child, tag } of procs) {
    if (child.exitCode === null || child.signalCode === null) {
      child.kill("SIGTERM");
      void tag;
    }
  }
  // Bounded grace period for clean shutdown (control plane closes HTTP,
  // journal and telemetry on SIGTERM).
  const deadline = Date.now() + 5000;
  for (const { child, tag } of procs) {
    while (child.exitCode === null && child.signalCode === null) {
      if (Date.now() > deadline) {
        console.error(prefixLine(tag, "grace period elapsed — SIGKILL"));
        child.kill("SIGKILL");
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

async function main(): Promise<number> {
  console.error("CASES dev: starting control plane (8420) + web GUI (8421).");
  console.error("CASES dev: ensure `pnpm ports:allocate` has been run on this machine.");

  const api = start("api", process.execPath, [
    "--import",
    "tsx",
    "apps/control-plane/src/start.ts"
  ]);
  const web = start("web", "pnpm", ["--filter", "cases-web", "run", "dev"]);

  const procs = [api, web];

  let shuttingDown = false;
  let exitCode = 0;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`\nCASES dev: received ${signal}, stopping…`);
    void stopAll(procs).then(() => process.exit(exitCode));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // First child to exit (crash, not our shutdown) ends the whole dev session.
  const exit = await new Promise<number>((resolve) => {
    for (const { child, tag } of procs) {
      child.on("exit", (code, signal) => {
        if (shuttingDown) return;
        const detail = signal !== null ? `signal ${signal}` : `code ${code}`;
        console.error(`CASES dev: [${tag}] exited (${detail}) — stopping all.`);
        shuttingDown = true;
        exitCode = typeof code === "number" && code !== 0 ? code : 1;
        void stopAll(procs).then(() => resolve(exitCode));
      });
    }
  });

  return exit;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
