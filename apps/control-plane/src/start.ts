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
  // Structured logs through the observability port (spec §Structured logs +
  // §Observability) — the app never imports @opentelemetry/* directly.
  const log = root.observability.logger().child({ component: "s3-control" });
  if (root.recoveredOrphans.length > 0) {
    log.info("CASES orphan recovery: closed non-terminal run lane(s)", {
      count: root.recoveredOrphans.length,
      runIds: root.recoveredOrphans
    });
  }
  if (root.restoredRuns > 0) {
    log.info("CASES projection rebuild: restored run read models from the durable journal", {
      count: root.restoredRuns
    });
  }
  // GET /metrics (spec §API; ADR-0026): the live Prometheus exposition handler
  // when OTel is on. Spread conditionally (exactOptionalPropertyTypes) so the
  // endpoint is present-but-empty (200, no body) when telemetry is off.
  const metricsHandler = root.observability.metricsHandler();
  const { app, drainRuns } = await buildApp({
    logger: true,
    runRoutes: root.runRouteDeps(),
    // cases.http.request (spec §Observability): wrap every HTTP request in a
    // span. Reads the OTel global providers (no-op when telemetry is off).
    telemetry: root.observability.telemetry(),
    ...(metricsHandler !== undefined ? { metricsHandler } : {})
  });

  await app.listen({ host: root.config.host, port: root.config.port });
  log.info(
    `CASES control plane listening on ${root.config.host}:${root.config.port} (loopback-only)`
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      process.exit(1); // second signal: force exit
    }
    shuttingDown = true;
    log.info(`received ${signal}, draining…`);
    const drain = Promise.race([
      drainRuns().then(() => "drained" as const),
      new Promise<"timeout">((resolve) => {
        setTimeout(() => resolve("timeout"), DRAIN_TIMEOUT_MS).unref();
      })
    ]);
    const outcome = await drain;
    await app.close();
    await root.close();
    log.info(`shutdown complete (${outcome})`);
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
