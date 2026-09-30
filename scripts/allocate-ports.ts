/**
 * CASES port allocator.
 *
 * Behavior (spec §Port allocation):
 * 1. Scans loopback listeners.
 * 2. Permanently excludes 8080 and 8090.
 * 3. Tests candidates beginning at 8420.
 * 4. Writes the selected ports to var/config/ports.json.
 * 5. Normal startup uses that manifest.
 * 6. If a selected port later becomes occupied, startup fails clearly.
 * 7. CASES MUST NOT silently move to another port after initialization.
 *
 * Run `pnpm ports:allocate` to (re)allocate; `pnpm ports:show` to display.
 * `--reallocate` performs an explicit reallocation even when a manifest exists.
 */
import { createServer } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const MANIFEST_PATH = resolve(repoRoot, "var/config/ports.json");

export const RESERVED_PORTS = Object.freeze({
  webui: 8080,
  llamaCpp: 8090
});

export const PORT_CANDIDATES = Object.freeze([
  { key: "controlPlane", candidate: 8420 },
  { key: "webDevelopment", candidate: 8421 },
  { key: "integrationTest", candidate: 8422 },
  { key: "prometheus", candidate: 8423 },
  { key: "otlpGrpc", candidate: 8431 },
  { key: "otlpHttp", candidate: 8432 }
] as const);

export type PortAllocation = Readonly<Record<(typeof PORT_CANDIDATES)[number]["key"], number>>;

export interface PortsManifest {
  readonly $schema: string;
  readonly version: 1;
  readonly reserved: { webui: number; llamaCpp: number };
  readonly cases: PortAllocation;
  readonly allocatedAt: string;
  readonly host: string;
}

/** Attempt to bind 127.0.0.1:port; resolve true when the port is free. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.once("listening", () => {
      server.close(() => resolvePromise(true));
    });
    server.listen(port, "127.0.0.1");
  });
}

export async function allocatePorts(
  candidates: readonly { key: string; candidate: number }[] = PORT_CANDIDATES
): Promise<Record<string, number>> {
  const allocated: Record<string, number> = {};
  for (const { key, candidate } of candidates) {
    let port = candidate;
    while (
      port < 8460 &&
      (RESERVED_PORTS.webui === port ||
        RESERVED_PORTS.llamaCpp === port ||
        Object.values(allocated).includes(port) ||
        (await isPortFree(port)) === false)
    ) {
      port += 1;
    }
    if (port >= 8460) {
      throw new Error(`No free port found for ${key} starting at ${candidate}`);
    }
    allocated[key] = port;
  }
  return allocated as Record<string, number>;
}

export function buildManifest(allocated: PortAllocation, host = "127.0.0.1"): PortsManifest {
  return Object.freeze({
    $schema: "./ports.schema.json",
    version: 1,
    reserved: { ...RESERVED_PORTS },
    cases: { ...allocated },
    allocatedAt: new Date().toISOString(),
    host
  });
}

export function loadManifest(path: string = MANIFEST_PATH): PortsManifest | null {
  if (!existsSync(path)) return null;
  const raw = readFileSync(path, "utf8");
  const parsed: unknown = JSON.parse(raw);
  return validateManifest(parsed);
}

export function validateManifest(value: unknown): PortsManifest {
  if (typeof value !== "object" || value === null) {
    throw new Error("ports manifest must be a JSON object");
  }
  const m = value as Record<string, unknown>;
  if (m["version"] !== 1) throw new Error("unsupported ports manifest version");
  const reserved = m["reserved"] as Record<string, unknown> | undefined;
  const cases = m["cases"] as Record<string, unknown> | undefined;
  if (!reserved || reserved["webui"] !== 8080 || reserved["llamaCpp"] !== 8090) {
    throw new Error("ports manifest reserved block must pin webui=8080 llamaCpp=8090");
  }
  const allocation: Record<string, number> = {};
  for (const { key } of PORT_CANDIDATES) {
    const port = cases?.[key];
    if (typeof port !== "number" || !Number.isInteger(port) || port < 8420) {
      throw new Error(`ports manifest missing valid cases.${key} (integer >= 8420)`);
    }
    if (port === 8080 || port === 8090) {
      throw new Error(`ports manifest allocated reserved port ${port}`);
    }
    allocation[key] = port;
  }
  const ports = Object.values(allocation);
  if (new Set(ports).size !== ports.length) {
    throw new Error("ports manifest contains duplicate allocations");
  }
  return m as unknown as PortsManifest;
}

export async function assertManifestBindable(manifest: PortsManifest): Promise<void> {
  const problems: string[] = [];
  for (const [name, port] of Object.entries(manifest.cases)) {
    if (!(await isPortFree(port))) problems.push(`${name}:${port}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `Selected CASES port(s) ${problems.join(", ")} are occupied. ` +
        "Run `pnpm ports:allocate --reallocate` after freeing them. " +
        "CASES never silently moves to another port."
    );
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const show = args.has("--show");
  const reallocate = args.has("--reallocate");

  if (show) {
    const manifest = loadManifest();
    if (manifest === null) {
      console.error("No port manifest found. Run `pnpm ports:allocate` first.");
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(manifest, null, 2));
    const bindable = await assertManifestBindable(manifest);
    void bindable;
    console.error("All manifest ports are currently bindable.");
    return;
  }

  const existing = loadManifest();
  if (existing !== null && !reallocate) {
    console.error(
      `Port manifest already exists at var/config/ports.json: ${JSON.stringify(existing.cases)}`
    );
    console.error("It is in use. Pass --reallocate to perform an explicit reallocation.");
    process.exitCode = 1;
    return;
  }

  console.error("Scanning loopback listeners (reserved: 8080 webui, 8090 llama.cpp)…");
  const allocated = (await allocatePorts()) as unknown as PortAllocation;
  const manifest = buildManifest(allocated);
  mkdirSync(dirname(MANIFEST_PATH), { recursive: true });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  console.error(`Wrote ${MANIFEST_PATH}:`);
  console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
