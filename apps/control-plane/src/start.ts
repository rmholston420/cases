/**
 * Control-plane process entry point (spec §Startup sequence + §Shutdown).
 *
 * Build order (spec): configuration → constitution → journal → policy →
 * orchestrator → HTTP shell → listen. All listeners are loopback-only
 * (the configuration schema rejects non-loopback hosts).
 *
 * Shutdown: SIGINT/SIGTERM → stop accepting, drain in-flight runs
 * (bounded), close the journal, exit 0. A second signal force-exits.
 */
import { buildApp } from "./bootstrap/app.js";
import { buildCompositionRoot } from "./bootstrap/composition.js";

/** Bounded drain: never hold a run hostage past this window. */
const DRAIN_TIMEOUT_MS = 15_000;

async function main(): Promise<void> {
  const root = await buildCompositionRoot();
  if (root.recoveredOrphans.length > 0) {
    console.log(
      `CASES orphan recovery: closed ${root.recoveredOrphans.length} non-terminal run lane(s): ${root.recoveredOrphans.join(", ")}`
    );
  }
  if (root.restoredRuns > 0) {
    console.log(
      `CASES projection rebuild: restored ${root.restoredRuns} run read model(s) from the durable journal`
    );
  }
  const { app, drainRuns } = await buildApp({
    logger: true,
    runRoutes: root.runRouteDeps()
  });

  await app.listen({ host: root.config.host, port: root.config.port });
  app.log.info(
    `CASES control plane listening on ${root.config.host}:${root.config.port} (loopback-only)`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      process.exit(1); // second signal: force exit
    }
    shuttingDown = true;
    app.log.info(`received ${signal}, draining…`);
    const drain = Promise.race([
      drainRuns().then(() => "drained" as const),
      new Promise<"timeout">((resolve) => {
        setTimeout(() => resolve("timeout"), DRAIN_TIMEOUT_MS).unref();
      })
    ]);
    const outcome = await drain;
    await app.close();
    await root.close();
    app.log.info(`shutdown complete (${outcome})`);
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err: unknown) => {
  // Startup failure: log and exit non-zero (no partial listeners).
  console.error("CASES control plane failed to start:", err);
  process.exit(1);
});
