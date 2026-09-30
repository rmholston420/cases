/**
 * Wire validation for POST /api/v1/runs (spec §Run request).
 *
 * The request body is validated against the JSON Schema 2020-12 document
 * in @cases/contracts (single source of truth for wire shapes). Validation
 * is strict (unknown properties rejected) with full error collection;
 * failures surface as RFC 9457 problems in the HTTP layer.
 *
 * Lives in bootstrap because it is a driving-side (framework) concern:
 * the domain's own validateRunRequest (run.ts) governs the *command*
 * after wire-shape concerns are resolved.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

export interface RunRequestMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: string;
}

export interface RunRequestConfiguration {
  readonly model?: string;
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
}

export interface CreateRunRequestBody {
  readonly threadId?: string;
  readonly runId?: string;
  readonly messages: readonly RunRequestMessage[];
  readonly configuration?: RunRequestConfiguration;
}

/** A single human-readable validation failure. */
export interface WireError {
  readonly path: string;
  readonly message: string;
}

export type WireValidation =
  | { readonly ok: true; readonly value: CreateRunRequestBody }
  | { readonly ok: false; readonly errors: readonly WireError[] };

const DEFAULT_SCHEMA_URL = new URL(
  "../../../../packages/contracts/schemas/run-request.schema.json",
  import.meta.url
);

function formatError(err: ErrorObject): WireError {
  // Ajv reports `required` and `additionalProperties` against the parent
  // object, with the offending property name in `params`. Fold it in so
  // the path points at the actual field.
  const missing = err.params["missingProperty"];
  const extra = err.params["additionalProperty"];
  const field =
    err.keyword === "required" && typeof missing === "string"
      ? `.${missing}`
      : err.keyword === "additionalProperties" && typeof extra === "string"
        ? `.${extra}`
        : "";
  const base =
    err.instancePath === ""
      ? "$"
      : `$${err.instancePath.replace(/\//g, ".").replace(/\.(\d+)/g, "[$1]")}`;
  const path = `${base}${field}`;
  return { path, message: `${err.message ?? "invalid value"} (schema: ${err.keyword})` };
}

export class RunRequestValidator {
  /** Compiled validator; `errors` is populated on failure. */
  private readonly run: ((body: unknown) => boolean) & {
    readonly errors: readonly ErrorObject[] | null | undefined;
  };

  constructor(schemaPath: string = fileURLToPath(DEFAULT_SCHEMA_URL)) {
    const schema = JSON.parse(readFileSync(schemaPath, "utf8")) as {
      readonly [key: string]: unknown;
    };
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    this.run = ajv.compile(schema) as unknown as typeof this.run;
  }

  validate(body: unknown): WireValidation {
    if (this.run(body)) {
      return { ok: true, value: body as CreateRunRequestBody };
    }
    const errors = (this.run.errors ?? []).map(formatError);
    return { ok: false, errors };
  }
}
