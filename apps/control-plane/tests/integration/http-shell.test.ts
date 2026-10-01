/**
 * Live integration test for the HTTP shell (spec: live tests over mocks).
 *
 * The app listens on the reserved CASES integration-test port
 * (var/config/ports.json: integrationTest = 8422) and every assertion
 * goes through a real HTTP client (fetch) — no inject, no fetch mocks.
 * Files run sequentially (fileParallelism: false), so the port is shared
 * with run-endpoints.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/bootstrap/app.js";

const TEST_HOST = "127.0.0.1";
const TEST_PORT = 8422; // var/config/ports.json — integrationTest

let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  const built = await buildApp({ rateLimitMaxPerSecond: 200 });
  app = built.app;
  await app.listen({ host: TEST_HOST, port: TEST_PORT });
  base = `http://${TEST_HOST}:${TEST_PORT}`;
});

afterAll(async () => {
  await app?.close();
});

describe("control-plane HTTP shell (live, 127.0.0.1:8422)", () => {
  it("GET /healthz → 200 {status:ok}", async () => {
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({ status: "ok" });
  });

  it("GET /openapi.json → 200 with the 3.1.1 document", async () => {
    const res = await fetch(`${base}/openapi.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    const doc = (await res.json()) as { openapi: string; paths: object };
    expect(doc.openapi).toBe("3.1.1");
    expect(Object.keys(doc.paths)).toContain("/api/v1/runs");
  });

  it("GET /docs → 200 HTML (Swagger UI)", async () => {
    const res = await fetch(`${base}/docs`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    const html = await res.text();
    expect(html.toLowerCase()).toContain("swagger");
  });

  it("unknown route → 404 RFC 9457 problem", async () => {
    const res = await fetch(`${base}/nope`);
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/problem+json");
    const body = (await res.json()) as { type: string; title: string; status: number };
    expect(body.status).toBe(404);
    expect(body.title).toBe("Not Found");
    expect(body.type).toBe("about:blank");
  });

  it("security headers: strict CSP, nosniff, restrictive Permissions-Policy", async () => {
    const res = await fetch(`${base}/healthz`);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("permissions-policy")).toBe(
      "geolocation=(), camera=(), microphone=(), payment=()"
    );
  });

  it("rate limit → 429 RFC 9457 problem when the per-second ceiling is exceeded", async () => {
    const limitedBuilt = await buildApp({ rateLimitMaxPerSecond: 5 });
    const limited = limitedBuilt.app;
    const limitedPort = TEST_PORT + 1;
    await limited.listen({ host: TEST_HOST, port: limitedPort });
    try {
      const limitedBase = `http://${TEST_HOST}:${limitedPort}`;
      let saw429 = false;
      let problemOk = false;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${limitedBase}/healthz`);
        if (res.status === 429) {
          saw429 = true;
          expect(res.headers.get("content-type")).toContain("application/problem+json");
          const body = (await res.json()) as { title: string; status: number };
          problemOk = body.status === 429 && body.title === "Too Many Requests";
          break;
        }
      }
      expect(saw429).toBe(true);
      expect(problemOk).toBe(true);
    } finally {
      await limited.close();
    }
  });
});
