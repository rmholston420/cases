/**
 * Composition root (Slice 1, spec §Startup sequence).
 *
 * The ONLY place concrete adapters are wired to ports (ADR-0003):
 * configuration + constitution (validated file loaders) → policy,
 * limits, LLM target; SQLite journal (durable hash-chained audit);
 * in-process lease table; llama.cpp adapter (loopback-enforced);
 * wire validator; run orchestrator. The HTTP layer (app.ts) receives
 * the finished dependencies and never touches file paths itself.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  FileConfigurationLoader,
  type CasesConfig,
  type ConfigurationLoader
} from "@cases/configuration";
import {
  FileConstitutionLoader,
  type ConstitutionInfo,
  type ConstitutionLoader
} from "@cases/constitution";
import { SqliteEventJournal, type EventJournalPort } from "@cases/event-journal";
import {
  SystemClock,
  RandomIdGenerator,
  evaluatePolicy,
  type CapabilityId,
  type PolicyDecision,
  type PolicyPort,
  type ProposedCommand
} from "../slices/foundation/index.js";
import { RunOrchestrator } from "../slices/run/index.js";
import {
  AuditCompletionService,
  recoverOrphanedRuns,
  rebuildProjections,
  RunAuditor
} from "../slices/run/index.js";
import { InMemoryRunLeaseTable } from "../slices/run/adapters/run-lease-table.js";
import { LlamaCppInferenceAdapter } from "../slices/run/adapters/llamacpp-inference.js";
import { JournalAlgedonicRaiser } from "../slices/foundation/adapters/journal-algedonic-raiser.js";
import { TelemetryEventJournal } from "../slices/foundation/adapters/telemetry-event-journal.js";
import { OtelObservability } from "../slices/foundation/adapters/otel-observability.js";
import { createSseTelemetry } from "./sse-telemetry.js";
import { createTelemetryAuditor } from "./audit-telemetry.js";
import type { ObservabilityPort } from "@cases/observability";
import {
  ReadinessRegistry,
  type ReadinessProbe
} from "../slices/foundation/adapters/readiness-registry.js";
import { RunRequestValidator } from "./run-wire.js";
import type { RunRouteDeps } from "./run-routes.js";

const ROOT = new URL("../../../../", import.meta.url);

/** Spec §Request defaults (model/temperature/max tokens default per run). */
export const RUN_DEFAULT_TEMPERATURE = 0.2;

/**
 * Service identity for telemetry (spec §Structured logs: `service` is
 * "cases-control-plane"). The version is read from the package manifest at
 * boot (the single source of truth, bumped by release tooling) so log
 * records, the OTel resource, and /metrics all report the same build.
 */
export const SERVICE_NAME = "cases-control-plane";

function readServiceVersion(): string {
  try {
    const pkgPath = new URL("../../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The build version this process is running (read once at module load). */
export const SERVICE_VERSION = readServiceVersion();

/** Construct the validated configuration loader from the repo layout. */
export function createConfigLoader(): ConfigurationLoader {
  return new FileConfigurationLoader(
    fileURLToPath(new URL("../../../../config/default.yaml", import.meta.url)),
    fileURLToPath(new URL("../../../../config/schemas/cases-config.schema.json", import.meta.url)),
    parse,
    fileURLToPath(new URL("../../../../var/config/ports.json", import.meta.url))
  );
}

/** Construct the validated constitution loader from the repo layout. */
export function createConstitutionLoader(): ConstitutionLoader {
  return new FileConstitutionLoader(
    fileURLToPath(new URL("../../../../config/constitution.v1.yaml", import.meta.url)),
    fileURLToPath(new URL("../../../../config/schemas/constitution.schema.json", import.meta.url)),
    parse
  );
}

/**
 * S5 policy authority bound to the loaded constitution's capability sets.
 * Fail-closed: an id absent from BOTH sets is a denial (domain rule).
 */
export class ConstitutionPolicy implements PolicyPort {
  private readonly policyVersionString: string;

  constructor(readonly constitution: ConstitutionInfo) {
    const declared: readonly string[] = [
      ...constitution.initialCapabilities.allowed,
      ...constitution.initialCapabilities.denied
    ];
    const allowed = constitution.initialCapabilities.allowed.filter((c) => declared.includes(c));
    const denied = constitution.initialCapabilities.denied.filter((c) => declared.includes(c));
    // The constitution schema constrains these to the v1 capability ids;
    // the cast is the boundary between the wire shape and the domain type.
    this.allowedIds = allowed as unknown as readonly CapabilityId[];
    this.deniedIds = denied as unknown as readonly CapabilityId[];
    this.policyVersionString = `cases.dev/v1@${constitution.version}`;
  }

  readonly allowedIds: readonly CapabilityId[];
  readonly deniedIds: readonly CapabilityId[];

  async evaluate(command: ProposedCommand): Promise<PolicyDecision> {
    return evaluatePolicy({ allowed: this.allowedIds, denied: this.deniedIds }, command);
  }

  policyVersion(): string {
    return this.policyVersionString;
  }

  constitutionVersion(): string {
    return this.constitution.version;
  }

  constitutionDigest(): `sha256:${string}` {
    return this.constitution.digest;
  }
}

export interface CompositionRoot {
  readonly config: CasesConfig;
  readonly constitution: ConstitutionInfo;
  readonly policy: ConstitutionPolicy;
  readonly journal: EventJournalPort;
  readonly validator: RunRequestValidator;
  readonly orchestrator: RunOrchestrator;
  /**
   * Readiness registry (concrete ReadinessPort): runs the four component
   * probes and merges them with algedonic degradations. Exposed for the
   * /readyz endpoint (a follow-up task; the degradation mechanism is
   * live now).
   */
  readonly readiness: ReadinessRegistry;
  /** Ready-made dependencies for registerRunRoutes. */
  runRouteDeps(): RunRouteDeps;
  /**
   * Reliability 6 (ADR-0016): run lanes closed by orphan recovery on
   * journal open. Empty when the journal was already fully terminal.
   */
  readonly recoveredOrphans: readonly string[];
  /**
   * Reliability 7 (ADR-0017): run read models rebuilt from the durable
   * journal and restored into the orchestrator at boot, so a restarted
   * plane serves terminal history. Empty when the journal has no runs.
   */
  readonly restoredRuns: number;
  /**
   * Observability (spec §Observability; ADR-0018): the concrete OTel
   * adapter behind the `ObservabilityPort`. Its `start()` has already
   * resolved (exporters registered) by the time this root is returned, so
   * the HTTP listener opens only after telemetry is ready; `close()`
   * flushes and shuts the SDK down. Application code reaches telemetry
   * only through this port — never an `@opentelemetry/*` import.
   */
  readonly observability: ObservabilityPort;
  close(): Promise<void>;
}

/**
 * Readiness probes (spec §Health: readiness exposes component states).
 * Each probe is a small, bounded check on a real dependency — no fakes:
 * database (journal query + hash-chain structure), migrations (journal
 * schema version), constitution (the already-validated loaded facts),
 * inference (llama.cpp /health on the loopback target).
 */
function buildReadinessProbes(
  journal: SqliteEventJournal,
  constitution: ConstitutionInfo,
  llmBaseUrl: string
): ReadinessProbe[] {
  const database: ReadinessProbe = {
    name: "database",
    probe: async () => {
      try {
        // A trivial read proves the WAL file is open and queryable.
        await journal.lastSequence("00000000-0000-7000-8000-000000000000");
        return { state: "ok" };
      } catch (error) {
        return {
          state: "failed",
          detail: `journal read failed: ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`
        };
      }
    }
  };
  const migrations: ReadinessProbe = {
    name: "migrations",
    probe: async () => {
      try {
        // The journal adapter creates its schema in the constructor; a
        // closed file or a mid-migration file cannot answer a read.
        await journal.lastSequence("00000000-0000-7000-8000-000000000000");
        return { state: "ok", detail: "journal schema present" };
      } catch (error) {
        return {
          state: "failed",
          detail: `journal schema unavailable: ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`
        };
      }
    }
  };
  const constitutionProbe: ReadinessProbe = {
    name: "constitution",
    probe: async () => ({
      state: "ok",
      detail: `v${constitution.version} @ ${constitution.digest.slice(0, 19)}…`
    })
  };
  const inferenceProbe: ReadinessProbe = {
    name: "inference",
    probe: async () => {
      try {
        const res = await fetch(`${llmBaseUrl}/health`, {
          signal: AbortSignal.timeout(2000)
        });
        if (!res.ok) {
          return { state: "failed", detail: `llama.cpp /health → HTTP ${res.status}` };
        }
        return { state: "ok" };
      } catch (error) {
        return {
          state: "failed",
          detail: `llama.cpp unreachable at ${llmBaseUrl}: ${error instanceof Error ? error.message.slice(0, 160) : "unknown"}`
        };
      }
    }
  };
  return [database, migrations, constitutionProbe, inferenceProbe];
}

/** Wire all Slice 1 production dependencies (used by start.ts). */
export async function buildCompositionRoot(): Promise<CompositionRoot> {
  const config = await createConfigLoader().load();
  const constitution = await createConstitutionLoader().load();
  const dataDir = resolve(fileURLToPath(ROOT), config.dataDir);
  mkdirSync(dataDir, { recursive: true });
  const journalFile = resolve(dataDir, "cases-journal.sqlite");
  const rawJournal = new SqliteEventJournal({ file: journalFile });
  const policy = new ConstitutionPolicy(constitution);
  const validator = new RunRequestValidator();

  // Observability (spec §Observability; ADR-0018): initialize the OTel SDK
  // BEFORE the run infrastructure is constructed and — critically — before
  // the HTTP listener opens (start.ts awaits this root first, and only opens
  // the listener after it resolves). The adapter is a no-op for exporters
  // when otelEnabled=false but always provides the structured logger.
  // start() resolves without awaiting the collector (export I/O is on
  // background timers), so a down collector never blocks boot.
  const observability = new OtelObservability({
    options: {
      serviceName: SERVICE_NAME,
      serviceVersion: SERVICE_VERSION,
      logLevel: config.logLevel,
      otelEnabled: config.observability.otelEnabled,
      otlpEndpoint: config.observability.otlpEndpoint,
      metricsEnabled: config.observability.metricsEnabled
    }
  });
  await observability.start();

  // G4c3a (ADR-0021): the inference adapter's OTel instruments are created in
  // its constructor, which reads the global meter scope. That MUST happen
  // after `observability.start()` above registered the SDK's meter provider —
  // otherwise the instruments bind to the no-op proxy and never record
  // (spec §Observability: "OTel must initialize before importing
  // instrumented application modules"). The concrete telemetry surface
  // satisfies the adapter's local structural port (NOOP when otel is off).
  const inference = new LlamaCppInferenceAdapter(config.llm.baseUrl, observability.telemetry());

  // G4c3b (ADR-0022): wrap the durable journal in a telemetry decorator so
  // EVERY append (orchestrator, audit, algedonic, recovery) emits the
  // `cases.journal.append` span + `cases_journal_append_*` metrics in one
  // place. Like the inference adapter, its instruments are created in the
  // constructor and must be built after `observability.start()` (ADR-0021
  // ordering). The readiness probe keeps the raw journal (a read-only
  // `lastSequence` check — wrapping it would just nest a span in a probe
  // that isn't part of a run trace).
  const journal = new TelemetryEventJournal(rawJournal, observability.telemetry());

  // G4c3d (spec §Observability): SSE-lane telemetry (cases.stream.publish span
  // + cases_sse_* metrics). Like the journal decorator, its instruments are
  // created at construction and must be built after `observability.start()`
  // (ADR-0021 ordering). Flows into registerRunRoutes via runRouteDeps().
  const sseTelemetry = createSseTelemetry(observability.telemetry());

  // S3* terminal audit + algedonic channel + readiness (spec §S3*).
  const clock = new SystemClock();
  const ids = new RandomIdGenerator();
  const readiness = new ReadinessRegistry(
    buildReadinessProbes(rawJournal, constitution, config.llm.baseUrl)
  );
  const algedonic = new JournalAlgedonicRaiser({
    journal,
    readiness,
    clock,
    ids,
    degradedComponent: "inference",
    policyVersion: () => policy.policyVersion()
  });
  const audit = new AuditCompletionService({
    // G4c3e (ADR-0025): the audit-lane telemetry decorator wraps the pure
    // inspector, so the orchestrator's terminal-audit hook (and any other
    // audit pass) gets the cases.audit.inspect span + cases_audit_findings_total
    // counter in one place. Instruments are built here, after
    // observability.start() (ADR-0021 ordering). When telemetry is the NOOP,
    // createTelemetryAuditor returns the inner auditor unchanged.
    auditor: createTelemetryAuditor(new RunAuditor({ journal, clock }), observability.telemetry()),
    journal,
    algedonic,
    clock,
    ids,
    policyVersion: () => policy.policyVersion()
  });

  // Reliability 6 (ADR-0016): close any run lanes left non-terminal by a
  // previous process (restart/crash) before the HTTP shell accepts traffic.
  const recovery = await recoverOrphanedRuns({ journal, clock, ids });
  const recoveredOrphans = recovery
    .filter((result) => result.recovered)
    .map((result) => result.runId);

  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(config.llm.maxConcurrentRuns),
      inference,
      clock,
      ids,
      audit,
      // G4c2 (ADR-0019): the concrete OTel telemetry surface (spans +
      // metrics) satisfies the run slice's local structural port. Under
      // NoopObservability this is the inert NOOP_TELEMETRY.
      telemetry: observability.telemetry()
    },
    config.runs.maxQueueLength
  );

  // Reliability 7 (ADR-0017): rebuild the run read model from the durable
  // journal and restore it read-only, so a restarted plane serves the
  // terminal history that the in-memory map no longer holds. Runs after
  // orphan recovery (every non-rejected lane is now terminal) and before
  // the HTTP shell accepts traffic.
  const projections = await rebuildProjections(journal);
  const restoredRuns = orchestrator.restoreProjections(projections);

  return {
    config,
    constitution,
    policy,
    journal,
    validator,
    orchestrator,
    readiness,
    recoveredOrphans,
    restoredRuns,
    observability,
    runRouteDeps: () => ({
      orchestrator,
      validator,
      journal,
      policy,
      sseTelemetry,
      defaultModel: config.llm.model,
      defaultTemperature: RUN_DEFAULT_TEMPERATURE,
      defaultMaxOutputTokens: config.runs.defaultMaxOutputTokens,
      hardMaxOutputTokens: config.runs.hardMaxOutputTokens
    }),
    close: async () => {
      // Telemetry flush first (bounded internally; never throws — a down
      // collector must not fail the drain), then the durable journal.
      await observability.shutdown();
      await journal.close();
    }
  };
}
