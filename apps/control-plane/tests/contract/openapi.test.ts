/**
 * Contract test: the OpenAPI document is a valid 3.1.1 document and
 * cross-checks the Slice 1 API surface against the executable contract
 * (@cases/contracts status list and the run-request JSON Schema).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { validate } from "@readme/openapi-parser";
import { CASES_OPENAPI } from "../../src/bootstrap/openapi.js";
import { RUN_STATUSES } from "@cases/contracts";

const doc = CASES_OPENAPI as unknown as Record<string, unknown>;

type Response = { description?: string; content?: Record<string, unknown> };
type Operation = { responses: Record<string, Response> };
type SchemaNode = {
  additionalProperties?: unknown;
  required?: readonly string[];
  properties?: Record<
    string,
    {
      minItems?: number;
      maxItems?: number;
      maxLength?: number;
      additionalProperties?: unknown;
      required?: readonly string[];
      enum?: readonly (string | null)[];
      items?: SchemaNode;
    }
  >;
};

function responsesOf(path: string, method: string): Record<string, Response> {
  const paths = doc["paths"] as Record<string, Record<string, Operation>>;
  const op = paths[path]?.[method];
  expect(op, `${method.toUpperCase()} ${path} must exist`).toBeDefined();
  return (op as Operation).responses;
}

function hasProblemContent(responses: Record<string, Response>, code: string): boolean {
  const r = responses[code];
  expect(r, `${code} response must be declared`).toBeDefined();
  const content = r?.content;
  return content !== undefined && content !== null && "application/problem+json" in content;
}

function componentSchemas(): Record<string, SchemaNode> {
  return (doc["components"] as { schemas: Record<string, SchemaNode> }).schemas;
}

describe("CASES OpenAPI document", () => {
  it("is a valid OpenAPI 3.1.1 document", async () => {
    // Throws on any structural or $ref error.
    await validate(doc as never);
    expect(doc["openapi"]).toBe("3.1.1");
  });

  it("declares the full Slice 1 path set", () => {
    const paths = Object.keys(doc["paths"] as Record<string, unknown>).sort();
    expect(paths).toEqual([
      "/api/v1/runs",
      "/api/v1/runs/{runId}",
      "/api/v1/runs/{runId}/cancel",
      "/api/v1/runs/{runId}/events",
      "/docs",
      "/healthz",
      "/metrics",
      "/openapi.json"
    ]);
  });

  it("every run/meta operation declares 500; /healthz and /metrics are 200-only", () => {
    const ops: Array<[string, string]> = [
      ["/api/v1/runs", "post"],
      ["/api/v1/runs", "get"],
      ["/api/v1/runs/{runId}", "get"],
      ["/api/v1/runs/{runId}/cancel", "post"],
      ["/api/v1/runs/{runId}/events", "get"],
      ["/openapi.json", "get"],
      ["/docs", "get"]
    ];
    for (const [path, method] of ops) {
      expect(hasProblemContent(responsesOf(path, method), "500"), `${method} ${path}`).toBe(true);
    }
    // Liveness: no expensive checks, so no error codes are declared.
    expect(Object.keys(responsesOf("/healthz", "get"))).toEqual(["200"]);
    // Metrics: a scrape never "fails" from the client's view — 200 with an
    // empty body when telemetry is off, a text/plain body when it is on.
    expect(Object.keys(responsesOf("/metrics", "get"))).toEqual(["200"]);
    expect(responsesOf("/metrics", "get")["200"]?.content?.["text/plain"]).toBeDefined();
  });

  it("createRun: 202 success, 403/422/429 problem codes", () => {
    const responses = responsesOf("/api/v1/runs", "post");
    expect(responses["202"]?.content?.["application/json"]).toBeDefined();
    expect(hasProblemContent(responses, "403")).toBe(true);
    expect(hasProblemContent(responses, "422")).toBe(true);
    expect(hasProblemContent(responses, "429")).toBe(true);
  });

  it("getRun: 404; cancelRun: 403/404/409 problem codes", () => {
    expect(hasProblemContent(responsesOf("/api/v1/runs/{runId}", "get"), "404")).toBe(true);
    const cancel = responsesOf("/api/v1/runs/{runId}/cancel", "post");
    expect(cancel["202"]?.content?.["application/json"]).toBeDefined();
    expect(hasProblemContent(cancel, "403")).toBe(true);
    expect(hasProblemContent(cancel, "404")).toBe(true);
    expect(hasProblemContent(cancel, "409")).toBe(true);
  });

  it("events: SSE content type, 404, 416", () => {
    const responses = responsesOf("/api/v1/runs/{runId}/events", "get");
    expect(responses["200"]?.content?.["text/event-stream"]).toBeDefined();
    expect(hasProblemContent(responses, "404")).toBe(true);
    expect(hasProblemContent(responses, "416")).toBe(true);
  });

  it("Run.status enum matches the executable contract", () => {
    const status = componentSchemas()["Run"]?.properties?.["status"];
    expect(status?.enum).toEqual([...RUN_STATUSES]);
  });

  it("CreateRunRequest mirrors the contracts run-request JSON Schema", () => {
    const schemaPath = resolve(
      __dirname,
      "../../../../packages/contracts/schemas/run-request.schema.json"
    );
    const contractSchema = JSON.parse(readFileSync(schemaPath, "utf8")) as SchemaNode;
    const apiSchema = componentSchemas()["CreateRunRequest"];
    expect(apiSchema?.additionalProperties).toBe(contractSchema.additionalProperties);
    expect(apiSchema?.required).toEqual(contractSchema.required);
    expect(apiSchema?.properties?.["messages"]?.minItems).toBe(
      contractSchema.properties?.["messages"]?.minItems
    );
    expect(apiSchema?.properties?.["messages"]?.maxItems).toBe(
      contractSchema.properties?.["messages"]?.maxItems
    );
    const item = apiSchema?.properties?.["messages"]?.items;
    const contractItem = contractSchema.properties?.["messages"]?.items;
    expect(item?.additionalProperties).toBe(contractItem?.additionalProperties);
    expect(item?.required).toEqual(contractItem?.required);
    expect(item?.properties?.["content"]?.maxLength).toBe(
      contractItem?.properties?.["content"]?.maxLength
    );
  });
});
