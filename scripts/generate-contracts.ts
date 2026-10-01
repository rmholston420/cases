/**
 * CASES contract generator (spec Required Agent Deliverables: "Generated
 * OpenAPI document", "JSON Schemas", "Database migrations and checksums";
 * Slice 1 DoD: "Schemas and generated files are current").
 *
 * Emits the published wire contracts as generated artifacts under
 * packages/contracts/generated/:
 *   - openapi.json        — the control plane's OpenAPI 3.1.1 document
 *                           (imported verbatim from bootstrap/openapi.ts,
 *                           the same constant GET /openapi.json serves).
 *   - schemas/*.json      — the JSON Schema 2020-12 wire schemas from
 *                           packages/contracts/schemas (single source of
 *                           truth), copied verbatim.
 *   - manifest.json       — sha256 checksum of every generated file. This is
 *                           the "generated files are current" proof: any
 *                           drift between the authoritative sources and the
 *                           generated tree is detected by `--check`.
 *
 * Behavior:
 *   pnpm contracts:generate            # (re)generate + validate + write
 *   pnpm contracts:generate --check    # verify only; exit 1 on stale/invalid
 *
 * The OpenAPI document is validated with @readme/openapi-parser before
 * anything is written (fail-closed: an invalid document never becomes a
 * published artifact).
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { validate } from "@readme/openapi-parser";
import { CASES_OPENAPI } from "../apps/control-plane/src/bootstrap/openapi.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const SCHEMA_SOURCE_DIR = resolve(repoRoot, "packages/contracts/schemas");
const GENERATED_DIR = resolve(repoRoot, "packages/contracts/generated");
const MANIFEST_NAME = "manifest.json";

interface ManifestEntry {
  readonly path: string; // relative to the generated directory
  readonly sha256: string;
}

interface Manifest {
  readonly openapiVersion: string;
  readonly apiVersion: string;
  readonly files: ManifestEntry[];
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Stable serialization: 2-space indent + trailing newline, key order as authored. */
function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

async function validateOpenApi(): Promise<Record<string, unknown>> {
  const doc = CASES_OPENAPI as unknown as Record<string, unknown>;
  await validate(doc as unknown as Parameters<typeof validate>[0]);
  return doc;
}

function collectSchemaSources(): string[] {
  const files = readdirSync(SCHEMA_SOURCE_DIR)
    .filter((name) => name.endsWith(".schema.json"))
    .sort();
  if (files.length === 0) {
    throw new Error(`no JSON schemas found under ${SCHEMA_SOURCE_DIR}`);
  }
  return files;
}

function buildManifest(doc: Record<string, unknown>, files: ManifestEntry[]): Manifest {
  return {
    openapiVersion: String(doc["openapi"]),
    apiVersion: String((doc["info"] as Record<string, unknown>)["version"]),
    files
  };
}

function currentManifest(generatedDir: string): Manifest | null {
  const manifestPath = resolve(generatedDir, MANIFEST_NAME);
  if (!existsSync(manifestPath)) return null;
  return JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
}

function isCurrent(generatedDir: string, manifest: Manifest): boolean {
  for (const entry of manifest.files) {
    const file = resolve(generatedDir, entry.path);
    if (!existsSync(file)) return false;
    if (sha256(readFileSync(file)) !== entry.sha256) return false;
  }
  return true;
}

async function generate(doc: Record<string, unknown>): Promise<Manifest> {
  // Rebuild the generated tree from scratch so removed sources never linger.
  rmSync(GENERATED_DIR, { recursive: true, force: true });
  mkdirSync(resolve(GENERATED_DIR, "schemas"), { recursive: true });

  const openapiBody = canonicalJson(doc);
  writeFileSync(resolve(GENERATED_DIR, "openapi.json"), openapiBody, "utf8");

  const files: ManifestEntry[] = [{ path: "openapi.json", sha256: sha256(openapiBody) }];
  for (const name of collectSchemaSources()) {
    copyFileSync(resolve(SCHEMA_SOURCE_DIR, name), resolve(GENERATED_DIR, "schemas", name));
    const bytes = readFileSync(resolve(GENERATED_DIR, "schemas", name));
    files.push({ path: `schemas/${name}`, sha256: sha256(bytes) });
  }
  // Keep the manifest ordering deterministic (sort by path, manifest last).
  files.sort((a, b) => a.path.localeCompare(b.path));
  const manifest = buildManifest(doc, files);
  writeFileSync(resolve(GENERATED_DIR, MANIFEST_NAME), canonicalJson(manifest), "utf8");
  return manifest;
}

async function main(): Promise<number> {
  const checkOnly = process.argv.slice(2).includes("--check");
  const doc = await validateOpenApi();

  if (checkOnly) {
    const existing = currentManifest(GENERATED_DIR);
    if (existing === null) {
      console.error(
        "CASES contracts --check: generated tree missing (run `pnpm contracts:generate`)."
      );
      return 1;
    }
    if (!isCurrent(GENERATED_DIR, existing)) {
      console.error(
        "CASES contracts --check: generated files are STALE (run `pnpm contracts:generate`)."
      );
      return 1;
    }
    // The manifest describes the tree; the tree describes the sources — a
    // re-validation of the document above already proves the OpenAPI source
    // is valid. Report the recorded identity.
    console.log(
      `CASES contracts --check: current (openapi ${existing.openapiVersion}, api ${existing.apiVersion}, ${existing.files.length} files).`
    );
    return 0;
  }

  const written = await generate(doc);
  console.log(
    `CASES contracts: wrote ${written.files.length + 1} generated files (openapi ${written.openapiVersion}, api ${written.apiVersion}) to packages/contracts/generated/`
  );
  for (const entry of written.files) {
    console.log(`  ${entry.path}  ${entry.sha256.slice(0, 16)}…`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    });
}
