/**
 * Configuration adapter (Slice 0).
 *
 * Loads config/default.yaml, validates it against a JSON Schema 2020-12
 * document, applies environment overrides (CASES_*), and merges the
 * persisted port manifest (var/config/ports.json). Unknown keys are
 * rejected — configuration drift is a startup failure, not a warning.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { SchemaObject } from "ajv";

export interface LlmConfig {
  baseUrl: string;
  model: string;
  connectTimeoutMs: number;
  idleTimeoutMs: number;
  maxConcurrentRuns: number;
  discoveryIntervalMs: number;
}

export interface RunsConfig {
  defaultMaxOutputTokens: number;
  hardMaxOutputTokens: number;
  defaultRunTimeoutMs: number;
  maxQueueLength: number;
  cancellationGraceMs: number;
  defaultDisconnectPolicy: "cancel" | "detach";
}

export interface ObservabilityConfig {
  otelEnabled: boolean;
  otlpEndpoint: string;
  metricsEnabled: boolean;
  metricsPath: string;
}

export interface JournalConfig {
  deltaBatchMs: number;
  deltaBatchBytes: number;
  heartbeatSeconds: number;
}

export type ReasoningPolicy = "discard" | "indicator";

export interface CasesConfig {
  host: string;
  port: number;
  webDevPort: number;
  dataDir: string;
  logDir: string;
  logLevel: string;
  umask: string;
  llm: LlmConfig;
  runs: RunsConfig;
  reasoningPolicy: ReasoningPolicy;
  observability: ObservabilityConfig;
  journal: JournalConfig;
  /** SHA-256 digest of the raw configuration bytes (post-merge, canonical). */
  digest: `sha256:${string}`;
}

export class ConfigurationError extends Error {
  override readonly name = "ConfigurationError";
  constructor(message: string) {
    super(message);
  }
}

export interface ConfigurationLoader {
  load(env?: Record<string, string | undefined>): Promise<CasesConfig>;
}

/** Apply CASES_* environment overrides onto a raw config document. */
function applyEnvOverrides(
  doc: Record<string, unknown>,
  env: Record<string, string | undefined>
): void {
  const envPort = env["CASES_PORT"];
  if (envPort !== undefined) {
    const n = Number(envPort);
    if (!Number.isInteger(n) || n < 0 || n > 65535) {
      throw new ConfigurationError(`CASES_PORT must be an integer port, got "${envPort}"`);
    }
    doc["port"] = n;
  }
  const envHost = env["CASES_HOST"];
  if (envHost !== undefined) doc["host"] = envHost;
  const envBase = env["CASES_LLM_BASE_URL"];
  if (envBase !== undefined) {
    const llm = doc["llm"] as Record<string, unknown> | undefined;
    if (llm) llm["baseUrl"] = envBase;
  }
  const envModel = env["CASES_LLM_MODEL"];
  if (envModel !== undefined) {
    const llm = doc["llm"] as Record<string, unknown> | undefined;
    if (llm) llm["model"] = envModel;
  }
  const envLog = env["CASES_LOG_LEVEL"];
  if (envLog !== undefined) doc["logLevel"] = envLog;
}

/** Merge the persisted port manifest over the config (manifest wins). */
function applyPortManifest(doc: Record<string, unknown>, manifest: Record<string, unknown>): void {
  const cases = manifest["cases"] as Record<string, unknown> | undefined;
  if (!cases) {
    throw new ConfigurationError("port manifest is missing the 'cases' section");
  }
  const cp = cases["controlPlane"] as number | undefined;
  if (cp !== undefined) doc["port"] = cp;
  const ti = cases["testInstance"] as number | undefined;
  if (ti !== undefined) doc["webDevPort"] = ti;
}

export class FileConfigurationLoader implements ConfigurationLoader {
  constructor(
    private readonly configPath: string,
    private readonly schemaPath: string,
    private readonly yaml: (source: string) => unknown,
    private readonly portsPath?: string
  ) {}

  async load(env: Record<string, string | undefined> = process.env): Promise<CasesConfig> {
    let raw: string;
    try {
      raw = readFileSync(this.configPath, "utf8");
    } catch (err) {
      throw new ConfigurationError(
        `configuration unreadable at ${this.configPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    let doc: unknown;
    try {
      doc = this.yaml(raw);
    } catch (err) {
      throw new ConfigurationError(
        `configuration is not valid YAML: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
      throw new ConfigurationError("configuration root must be a mapping");
    }
    const record = doc as Record<string, unknown>;

    applyEnvOverrides(record, env);

    if (this.portsPath) {
      let manifestRaw: string;
      try {
        manifestRaw = readFileSync(this.portsPath, "utf8");
      } catch (err) {
        throw new ConfigurationError(
          `port manifest unreadable at ${this.portsPath}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      let manifest: unknown;
      try {
        manifest = JSON.parse(manifestRaw);
      } catch {
        throw new ConfigurationError(`port manifest at ${this.portsPath} is not valid JSON`);
      }
      if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
        throw new ConfigurationError("port manifest root must be an object");
      }
      applyPortManifest(record, manifest as Record<string, unknown>);
    }

    let schema: SchemaObject;
    try {
      schema = JSON.parse(readFileSync(this.schemaPath, "utf8")) as SchemaObject;
    } catch (err) {
      throw new ConfigurationError(
        `configuration schema unreadable at ${this.schemaPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const ajv = new Ajv2020({ strict: true, allErrors: true });
    const validate = ajv.compile(schema);
    if (!validate(record)) {
      throw new ConfigurationError(
        `configuration failed schema validation: ${JSON.stringify(validate.errors)}`
      );
    }

    const canonical = JSON.stringify(record);
    const digest =
      `sha256:${createHash("sha256").update(canonical).digest("hex")}` as `sha256:${string}`;

    return { ...(record as unknown as CasesConfig), digest };
  }
}
