/**
 * CASES OpenAPI 3.1.1 document (spec §Standard Interfaces: HTTP description
 * is OpenAPI 3.1.x; HTTP errors are RFC 9457 Problem Details).
 *
 * Hand-written and served statically at GET /openapi.json (with Swagger UI
 * at /docs). It is the executable contract for the Slice 1 API surface;
 * the contract test (tests/contract/openapi.test.ts) validates it with
 * @readme/openapi-parser and cross-checks every operation's responses.
 *
 * Lives in bootstrap because it is a driving-side (framework) artifact.
 */

function problemRef(title: string, description: string, status: number): Record<string, unknown> {
  return {
    description: `${title}: ${description} RFC 9457 Problem Details.`,
    content: {
      "application/problem+json": {
        schema: {
          $ref: "#/components/schemas/Problem"
        },
        examples: {
          [title.toLowerCase().replace(/\s+/g, "-")]: {
            value: {
              type: "about:blank",
              title,
              status,
              instance: "/api/v1/example"
            }
          }
        }
      }
    }
  };
}

function internalError(): Record<string, unknown> {
  return problemRef("Internal Server Error", "Unexpected control-plane failure.", 500);
}

function notFound(): Record<string, unknown> {
  return problemRef("Not Found", "The referenced run does not exist.", 404);
}

const validationFailedResponse: Record<string, unknown> = {
  description:
    "Unprocessable Content: the request body failed schema validation; field errors are listed. RFC 9457 Problem Details.",
  content: {
    "application/problem+json": {
      schema: { $ref: "#/components/schemas/Problem" },
      examples: {
        "validation-failed": {
          value: {
            type: "about:blank",
            title: "Unprocessable Content",
            status: 422,
            instance: "/api/v1/runs",
            errors: [
              {
                path: "$.messages",
                message: "must have required property (schema: required)"
              }
            ]
          }
        }
      }
    }
  }
};

export const CASES_OPENAPI = {
  openapi: "3.1.1",
  info: {
    title: "CASES Control Plane",
    version: "0.1.0",
    description:
      "Cybernetic Autonomous Software Engineering System — control plane API. " +
      "All listeners are loopback-only. Errors use RFC 9457 Problem Details; " +
      "event streams use AG-UI-compatible SSE."
  },
  servers: [{ url: "http://127.0.0.1:8420" }],
  tags: [
    { name: "health", description: "Liveness and readiness probes." },
    { name: "runs", description: "Coding runs (request, status, events, cancel)." },
    { name: "metrics", description: "Prometheus exposition (observability)." },
    { name: "meta", description: "API self-description." }
  ],
  paths: {
    "/healthz": {
      get: {
        tags: ["health"],
        operationId: "getHealthz",
        summary: "Liveness probe (no expensive checks).",
        security: [],
        responses: {
          "200": {
            description: "Process is alive.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["status"],
                  properties: { status: { const: "ok" } }
                }
              }
            }
          }
        }
      }
    },
    "/metrics": {
      get: {
        tags: ["metrics"],
        operationId: "getMetrics",
        summary:
          "Prometheus exposition of live metrics (spec §Observability). Serves real data when OpenTelemetry is enabled; an empty 200 when it is disabled.",
        security: [],
        responses: {
          "200": {
            description:
              "Prometheus text exposition. Body is the live metric series when telemetry is enabled, and empty when it is disabled.",
            content: {
              "text/plain": {
                schema: { type: "string" }
              }
            }
          }
        }
      }
    },
    "/api/v1/runs": {
      post: {
        tags: ["runs"],
        operationId: "createRun",
        summary: "Request a coding run.",
        description:
          "Validates the body against the run-request JSON Schema, authorizes the " +
          "model.chat capability, and admits the run (immediately if a concurrency " +
          "lease is free, otherwise into the bounded admission queue).",
        security: [],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateRunRequest" },
              examples: {
                minimal: {
                  value: {
                    messages: [{ id: "m1", role: "user", content: "Fix the bug" }]
                  }
                }
              }
            }
          }
        },
        responses: {
          "202": {
            description:
              "Run accepted. `queued` is true when the run entered the admission queue (ADR-0011).",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["run", "queued"],
                  properties: {
                    run: { $ref: "#/components/schemas/Run" },
                    queued: { type: "boolean" }
                  }
                }
              }
            }
          },
          "403": problemRef("Forbidden", "The policy evaluator denied the capability.", 403),
          "422": validationFailedResponse,
          "429": problemRef("Too Many Requests", "The admission queue is full.", 429),
          "500": internalError()
        }
      },
      get: {
        tags: ["runs"],
        operationId: "listRuns",
        summary: "List all runs (most recent first).",
        security: [],
        responses: {
          "200": {
            description: "All runs held by this control-plane instance.",
            content: {
              "application/json": {
                schema: {
                  type: "array",
                  items: { $ref: "#/components/schemas/Run" }
                }
              }
            }
          },
          "500": internalError()
        }
      }
    },
    "/api/v1/runs/{runId}": {
      get: {
        tags: ["runs"],
        operationId: "getRun",
        summary: "Read one run.",
        security: [],
        parameters: [runIdParam()],
        responses: {
          "200": {
            description: "The run record.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Run" }
              }
            }
          },
          "404": notFound(),
          "500": internalError()
        }
      }
    },
    "/api/v1/runs/{runId}/events": {
      get: {
        tags: ["runs"],
        operationId: "streamRunEvents",
        summary: "AG-UI-compatible SSE stream of run events (replay + live tail).",
        description:
          "Replays events after `Last-Event-ID` from the journal, transitions to " +
          "live tailing while the run is active, emits a heartbeat comment every " +
          "15 seconds, and closes after the terminal event. Rejects a requested " +
          "sequence beyond the stored end (416). Never duplicates an event id.",
        security: [],
        parameters: [
          runIdParam(),
          {
            name: "Last-Event-ID",
            in: "header",
            required: false,
            schema: { type: "string" },
            description: "Last event id already received; replay starts after it."
          }
        ],
        responses: {
          "200": {
            description: "Event stream (SSE).",
            content: {
              "text/event-stream": {
                schema: { type: "string" }
              }
            }
          },
          "400": problemRef("Bad Request", "Last-Event-ID is not a non-negative integer.", 400),
          "404": notFound(),
          "416": problemRef(
            "Range Not Satisfiable",
            "The requested replay position is beyond the stored end.",
            416
          ),
          "500": internalError()
        }
      }
    },
    "/api/v1/runs/{runId}/cancel": {
      post: {
        tags: ["runs"],
        operationId: "cancelRun",
        summary: "Request cancellation of an active run (spec §Cancellation).",
        description:
          "Authorizes `run.cancel` (fail-closed), records " +
          "cases.run.cancellation-requested.v1, and signals the upstream " +
          "abort. Idempotent for an already-requested cancellation. " +
          "Runs in a terminal state cannot be cancelled (409).",
        security: [],
        parameters: [runIdParam()],
        responses: {
          "202": {
            description: "Cancellation requested; the run will end as cancelled.",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["run"],
                  properties: { run: { $ref: "#/components/schemas/Run" } }
                }
              }
            }
          },
          "403": problemRef("Forbidden", "Policy denied the run.cancel capability.", 403),
          "404": notFound(),
          "409": problemRef(
            "Conflict",
            "The run is in a state that cannot be cancelled (e.g. terminal).",
            409
          ),
          "500": internalError()
        }
      }
    },
    "/openapi.json": {
      get: {
        tags: ["meta"],
        operationId: "getOpenApi",
        summary: "This document.",
        security: [],
        responses: {
          "200": {
            description: "The OpenAPI 3.1.1 document.",
            content: { "application/json": { schema: { type: "object" } } }
          },
          "500": internalError()
        }
      }
    },
    "/docs": {
      get: {
        tags: ["meta"],
        operationId: "getDocs",
        summary: "Swagger UI for /openapi.json.",
        security: [],
        responses: {
          "200": {
            description: "Interactive API documentation (HTML).",
            content: { "text/html": { schema: { type: "string" } } }
          },
          "500": internalError()
        }
      }
    }
  },
  components: {
    schemas: {
      CreateRunRequest: {
        type: "object",
        additionalProperties: false,
        required: ["messages"],
        properties: {
          threadId: { type: "string", minLength: 1 },
          runId: {
            type: "string",
            minLength: 1,
            description:
              "Client-supplied run id (reserved for idempotency; server generates when absent)."
          },
          messages: {
            type: "array",
            minItems: 1,
            maxItems: 1,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "role", "content"],
              properties: {
                id: { type: "string", minLength: 1 },
                role: { const: "user" },
                content: { type: "string", minLength: 1, maxLength: 131072 }
              }
            }
          },
          configuration: {
            type: "object",
            additionalProperties: false,
            properties: {
              model: { type: "string", minLength: 1 },
              temperature: { type: "number", minimum: 0, maximum: 2 },
              maxOutputTokens: { type: "integer", minimum: 1, maximum: 8192 }
            }
          }
        }
      },
      Run: {
        type: "object",
        additionalProperties: false,
        required: [
          "id",
          "threadId",
          "status",
          "model",
          "policyVersion",
          "requestedAt",
          "terminalReason",
          "queuePosition",
          "constitutionVersion",
          "constitutionDigest"
        ],
        properties: {
          id: { type: "string", minLength: 1 },
          threadId: { type: ["string", "null"] },
          status: {
            type: "string",
            enum: ["requested", "admitted", "running", "completed", "cancelled", "failed"]
          },
          model: { type: "string", minLength: 1 },
          policyVersion: { type: "string", minLength: 1 },
          requestedAt: { type: "string", format: "date-time" },
          terminalReason: {
            type: ["string", "null"],
            enum: ["completed", "cancelled", "failed", null]
          },
          queuePosition: {
            type: ["integer", "null"],
            minimum: 1,
            description: "1-based position in the admission queue; null when not queued."
          },
          constitutionVersion: {
            type: ["string", "null"],
            description:
              "Constitution version the run was governed by (Governance 1); null for lanes journaled before the field existed."
          },
          constitutionDigest: {
            type: ["string", "null"],
            description:
              "sha256 digest of the governing constitution (Governance 1); null for lanes journaled before the field existed."
          }
        }
      },
      Problem: {
        type: "object",
        required: ["type", "title", "status"],
        properties: {
          type: { type: "string", format: "uri" },
          title: { type: "string" },
          status: { type: "integer" },
          detail: { type: "string" },
          instance: { type: "string" },
          errors: {
            type: "array",
            description: "Field-level validation failures (422 only).",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["path", "message"],
              properties: {
                path: { type: "string" },
                message: { type: "string" }
              }
            }
          }
        }
      }
    }
  }
};

function runIdParam(): Record<string, unknown> {
  return {
    name: "runId",
    in: "path",
    required: true,
    schema: { type: "string", minLength: 1 },
    description: "Run id (uuidv7)."
  };
}

export type CasesOpenApi = typeof CASES_OPENAPI;
