/**
 * CASES environment verifier.
 *
 * Verifies the workstation preflight conditions (spec §Bootstrap procedure,
 * §Security model) and prints a machine-readable report. Exits non-zero if a
 * required condition fails.
 *
 * Checks:
 * 1. Node.js is 24.x LTS.
 * 2. pnpm is present.
 * 3. Git is present.
 * 4. Reserved ports 8080/8090 are recognized (8090 expected to serve llama.cpp).
 * 5. The llama.cpp server answers /health on the configured port.
 * 6. The ports manifest exists and passes schema validation.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import formatsPlugin from "ajv-formats";

// The default export is callable at runtime (addFormats), but its type is the
// plugin shape — cast to the callable signature.
const addFormats = formatsPlugin as unknown as (ajv: Ajv2020) => Ajv2020;

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

function nodeVersionOk(): CheckResult {
  const major = process.versions.node.split(".")[0] ?? "";
  const ok = major === "24";
  return {
    name: "node-24-lts",
    ok,
    detail: `node ${process.versions.node} (${ok ? "24 LTS OK" : "expected 24.x LTS"})`
  };
}

function pnpmAvailable(): CheckResult {
  try {
    const out = execFileSync("pnpm", ["--version"], { encoding: "utf8", timeout: 5000 });
    return { name: "pnpm", ok: true, detail: `pnpm ${out.trim()}` };
  } catch {
    return { name: "pnpm", ok: false, detail: "pnpm not found on PATH" };
  }
}

function gitAvailable(): CheckResult {
  try {
    const out = execFileSync("git", ["--version"], { encoding: "utf8", timeout: 5000 });
    return { name: "git", ok: true, detail: out.trim() };
  } catch {
    return { name: "git", ok: false, detail: "git not found on PATH" };
  }
}

/** A real TCP connect is the authoritative "someone is listening" test. */
function listenerOn(port: number): Promise<boolean> {
  return new Promise((res) => {
    const sock = net.connect({ host: "127.0.0.1", port });
    const done = (v: boolean) => {
      sock.destroy();
      res(v);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    sock.setTimeout(2000, () => done(false));
  });
}

async function llamaHealth(baseUrl: string): Promise<CheckResult> {
  const url = new URL("/health", baseUrl);
  try {
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      return { name: "llama-cpp-health", ok: false, detail: `GET /health -> HTTP ${res.status}` };
    }
    return {
      name: "llama-cpp-health",
      ok: true,
      detail: `GET /health -> ${res.status} at ${url.origin}`
    };
  } catch (err) {
    return {
      name: "llama-cpp-health",
      ok: false,
      detail: `GET /health failed: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

function portsManifestOk(manifestPath: string): CheckResult {
  try {
    const raw = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as {
      cases?: Record<string, number>;
      reserved?: Record<string, number>;
    };
    const schemaRaw = readFileSync(resolve(manifestPath, "..", "ports.schema.json"), "utf8");
    const schema = JSON.parse(schemaRaw) as object;
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);
    if (!validate(manifest)) {
      return {
        name: "ports-manifest",
        ok: false,
        detail: `schema validation failed: ${JSON.stringify(validate.errors)}`
      };
    }
    const cp = manifest.cases?.["controlPlane"];
    const bad = cp !== undefined && (cp === 8080 || cp === 8090);
    return {
      name: "ports-manifest",
      ok: !bad,
      detail: bad
        ? `controlPlane port ${cp} collides with a reserved port`
        : `controlPlane=${cp} valid`
    };
  } catch (err) {
    return {
      name: "ports-manifest",
      ok: false,
      detail: `cannot read ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, "..");
  const checks: CheckResult[] = [];

  checks.push(nodeVersionOk());
  checks.push(pnpmAvailable());
  checks.push(gitAvailable());

  // Reserved ports: 8090 should have llama.cpp listening; 8080 is reserved
  // for the (out-of-scope) WebUI regardless of current state.
  const p8090 = await listenerOn(8090);
  checks.push({
    name: "reserved-8090-llamacpp",
    ok: p8090,
    detail: p8090
      ? "127.0.0.1:8090 is serving (llama.cpp)"
      : "127.0.0.1:8090 has no listener (llama.cpp down?)"
  });
  const p8080 = await listenerOn(8080);
  checks.push({
    name: "reserved-8080-webui",
    ok: true, // informational: reserved either way
    detail: p8080 ? "127.0.0.1:8080 in use (reserved WebUI)" : "127.0.0.1:8080 free (reserved)"
  });

  // llama.cpp health — base URL from env, defaulting to the reserved 8090.
  const envUrl = process.env["CASES_LLM_BASE_URL"];
  const llmBaseUrl = envUrl ?? "http://127.0.0.1:8090";
  checks.push(await llamaHealth(llmBaseUrl));

  const manifestPath = resolve(root, "var/config/ports.json");
  checks.push(portsManifestOk(manifestPath));

  const failed = checks.filter((c) => !c.ok);
  for (const c of checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name.padEnd(26)} ${c.detail}`);
  }
  console.log(
    `\n${checks.length - failed.length}/${checks.length} checks passed` +
      (failed.length ? ` — ${failed.length} FAILED` : " — environment OK")
  );
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

void main();
