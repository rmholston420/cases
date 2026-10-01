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
import { mkdirSync } from "node:fs";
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
import { InMemoryRunLeaseTable } from "../slices/run/adapters/run-lease-table.js";
import { LlamaCppInferenceAdapter } from "../slices/run/adapters/llamacpp-inference.js";
import { RunRequestValidator } from "./run-wire.js";
import type { RunRouteDeps } from "./run-routes.js";

const ROOT = new URL("../../../../", import.meta.url);

/** Spec §Request defaults (model/temperature/max tokens default per run). */
export const RUN_DEFAULT_TEMPERATURE = 0.2;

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
  /** Ready-made dependencies for registerRunRoutes. */
  runRouteDeps(): RunRouteDeps;
  close(): Promise<void>;
}

/** Wire all Slice 1 production dependencies (used by start.ts). */
export async function buildCompositionRoot(): Promise<CompositionRoot> {
  const config = await createConfigLoader().load();
  const constitution = await createConstitutionLoader().load();
  const dataDir = resolve(fileURLToPath(ROOT), config.dataDir);
  mkdirSync(dataDir, { recursive: true });
  const journalFile = resolve(dataDir, "cases-journal.sqlite");
  const journal = new SqliteEventJournal({ file: journalFile });
  const policy = new ConstitutionPolicy(constitution);
  const inference = new LlamaCppInferenceAdapter(config.llm.baseUrl);
  const validator = new RunRequestValidator();
  const orchestrator = new RunOrchestrator(
    {
      journal,
      policy,
      leases: new InMemoryRunLeaseTable(config.llm.maxConcurrentRuns),
      inference,
      clock: new SystemClock(),
      ids: new RandomIdGenerator()
    },
    config.runs.maxQueueLength
  );

  return {
    config,
    constitution,
    policy,
    journal,
    validator,
    orchestrator,
    runRouteDeps: () => ({
      orchestrator,
      validator,
      journal,
      policy,
      defaultModel: config.llm.model,
      defaultTemperature: RUN_DEFAULT_TEMPERATURE,
      defaultMaxOutputTokens: config.runs.defaultMaxOutputTokens,
      hardMaxOutputTokens: config.runs.hardMaxOutputTokens
    }),
    close: () => journal.close()
  };
}
