/**
 * Constitution (S5 authority) — loading, validation, digest.
 *
 * The constitution is the machine-readable statement of the system's
 * identity and invariants. It is validated against a JSON Schema 2020-12
 * document at startup; an invalid constitution MUST prevent startup
 * (Slice 0 acceptance criterion).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { SchemaObject } from "ajv";
import formatsPlugin from "ajv-formats";

const addFormats = formatsPlugin as unknown as (ajv: Ajv2020) => Ajv2020;

export interface ConstitutionInvariant {
  id: string;
  statement: string;
}

export interface Constitution {
  apiVersion: string;
  kind: string;
  metadata: { name: string; version: string };
  identity: {
    fullName: string;
    shortName: string;
    purpose: string;
  };
  humanReservedPowers: string[];
  invariants: ConstitutionInvariant[];
  initialCapabilities: {
    allowed: string[];
    denied: string[];
  };
  algedonicTriggers: string[];
}

export interface ConstitutionInfo {
  version: string;
  name: string;
  /** SHA-256 hex digest of the raw file bytes. */
  digest: `sha256:${string}`;
  invariants: ConstitutionInvariant[];
  initialCapabilities: {
    allowed: string[];
    denied: string[];
  };
  algedonicTriggers: string[];
}

export class ConstitutionError extends Error {
  override readonly name = "ConstitutionError";
  constructor(message: string) {
    super(message);
  }
}

export interface ConstitutionLoader {
  /** Load + validate; throws ConstitutionError when invalid. */
  load(): Promise<ConstitutionInfo>;
}

/**
 * Filesystem-backed constitution loader.
 *
 * @param path         absolute path to the constitution YAML file
 * @param schemaPath   absolute path to the JSON Schema document
 */
export class FileConstitutionLoader implements ConstitutionLoader {
  constructor(
    private readonly path: string,
    private readonly schemaPath: string,
    private readonly yaml: (source: string) => unknown
  ) {}

  async load(): Promise<ConstitutionInfo> {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (err) {
      throw new ConstitutionError(
        `constitution unreadable at ${this.path}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const digest = `sha256:${createHash("sha256").update(raw).digest("hex")}` as `sha256:${string}`;

    let doc: unknown;
    try {
      doc = this.yaml(raw);
    } catch (err) {
      throw new ConstitutionError(
        `constitution is not valid YAML: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    let schema: SchemaObject;
    try {
      schema = JSON.parse(readFileSync(this.schemaPath, "utf8"));
    } catch (err) {
      throw new ConstitutionError(
        `constitution schema unreadable at ${this.schemaPath}: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    if (!validate(doc)) {
      throw new ConstitutionError(
        `constitution failed schema validation: ${JSON.stringify(validate.errors)}`
      );
    }

    const c = doc as Constitution;
    return {
      version: c.metadata.version,
      name: c.metadata.name,
      digest,
      invariants: c.invariants,
      initialCapabilities: c.initialCapabilities,
      algedonicTriggers: c.algedonicTriggers
    };
  }
}
