/**
 * Control-plane HTTP shell (Slice 1, spec §API + §Security Model).
 *
 * Drives-side composition: a Fastify instance bound to loopback with
 * helmet (strict CSP, nosniff, Permissions-Policy), a global rate limit,
 * RFC 9457 Problem Details on every error path (404 handler + error
 * handler + JSON parse failures), the static OpenAPI document at
 * /openapi.json, and Swagger UI at /docs.
 *
 * `buildApp` is pure construction (no listening) so tests drive it via
 * `app.inject`; the process entry point (start.ts) owns listen/shutdown.
 */
import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import type { HttpServerResponse, Telemetry } from "@cases/observability";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import {
  PolicyDeniedError,
  QueueFullError,
  RunNotFoundError,
  RunRequestInvalidError
} from "../slices/run/index.js";
import { CASES_OPENAPI } from "./openapi.js";
import type { RunRouteDeps } from "./run-routes.js";
import { registerRunRoutes, type RunRoutesHandle } from "./run-routes.js";

export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance?: string;
  errors?: readonly { path: string; message: string }[];
}

/** RFC 9457 response: content type, status, problem body. */
function problem(reply: FastifyReply, body: ProblemBody): void {
  reply
    .code(body.status)
    .header("content-type", "application/problem+json; charset=utf-8")
    .send(body);
}

function errorStatus(err: unknown): number {
  if (err instanceof RunNotFoundError) return 404;
  if (err instanceof PolicyDeniedError) return 403;
  if (err instanceof RunRequestInvalidError) return 422;
  if (err instanceof QueueFullError) return 429;
  if (
    err instanceof Error &&
    typeof (err as Error & { statusCode?: unknown }).statusCode === "number"
  ) {
    return (err as Error & { statusCode: number }).statusCode;
  }
  return 500;
}

function errorTitle(status: number): string {
  return status === 404
    ? "Not Found"
    : status === 403
      ? "Forbidden"
      : status === 422
        ? "Unprocessable Content"
        : status === 429
          ? "Too Many Requests"
          : "Internal Server Error";
}

export interface BuildAppOptions {
  /** Enable pino logging (disabled in tests). Default false. */
  logger?: boolean;
  /** Per-IP request ceiling per second (defense in depth; loopback-only). */
  rateLimitMaxPerSecond?: number;
  /**
   * When provided, the run endpoints (POST/GET /api/v1/runs[/:runId]) are
   * registered against these wired dependencies. Omitted in shell tests.
   */
  runRoutes?: RunRouteDeps;
  /**
   * The telemetry surface (spec §Observability). When provided, every HTTP
   * request is wrapped in a `cases.http.request` span. Omitted in the S2 shell
   * and shell-only tests, which then emit no request spans (the port no-ops
   * anyway when the SDK is off, but omitting keeps the shell pure).
   */
  telemetry?: Telemetry;
  /**
   * The live Prometheus exposition handler for `GET /metrics` (spec §API;
   * ADR-0026). When provided, the route hijacks the reply and lets the handler
   * write `text/plain` metrics to the raw response. Omitted (or the adapter
   * returns `undefined`) when OTel is off → the route answers an empty 200, so
   * the endpoint is always present (the OpenAPI contract holds) but inert.
   */
  metricsHandler?: (request: unknown, response: HttpServerResponse) => void;
}

export interface BuiltApp {
  readonly app: FastifyInstance;
  /** Await tracked run executions before shutdown (no-op when unregistered). */
  drainRuns(): Promise<void>;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<BuiltApp> {
  const app = Fastify({
    logger: options.logger ?? false,
    // Browser input may be malformed or excessively large (spec §Threats):
    // hard body ceiling before parsing.
    bodyLimit: 512 * 1024
  });

  // cases.http.request (spec §Observability): wrap EVERY request in a span.
  // Registered first so even rate-limited (429) and 404 responses get one.
  // The span opens here and closes off the raw response's `close` event —
  // NOT Fastify's `onResponse` hook — because the SSE /events route calls
  // reply.hijack(), which bypasses onResponse (a hijacked span would leak).
  // `close` fires for normal sends, error sends, and hijacked streams alike
  // (verified against light-my-request's inject response: end() → finish →
  // destroy() → close), so it is the single robust close point.
  if (options.telemetry !== undefined) {
    const telemetry = options.telemetry;
    app.addHook("onRequest", async (request, reply) => {
      // `routeOptions.url` is the route TEMPLATE (/api/v1/runs/:runId) —
      // low cardinality by construction. It is undefined on 404 (no matched
      // route); we deliberately do NOT fall back to the raw URL, which a
      // client can make unbounded.
      const route = request.routeOptions?.url;
      const span = telemetry.tracer.startSpan("cases.http.request", {
        "http.method": request.method,
        ...(route !== undefined ? { "http.route": route } : {})
      });
      // Correlate with the run when the route carries one (runs execute
      // asynchronously — this is a correlation attribute, not a parent/child
      // link, since the request returns 202 long before the run completes).
      const runId = (request.params as Record<string, string> | undefined)?.["runId"];
      if (runId !== undefined) {
        span.setAttribute("cases.run.id", runId);
      }
      let ended = false;
      const close = (): void => {
        if (ended) return;
        ended = true;
        span.setAttribute("http.response.status_code", reply.statusCode);
        span.end();
      };
      reply.raw.once("close", close);
    });
  }

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        "default-src": ["'self'"],
        "script-src": ["'self'"],
        "style-src": ["'self'", "'unsafe-inline'"],
        "img-src": ["'self'", "data:"],
        "connect-src": ["'self'"]
      }
    },
    crossOriginResourcePolicy: { policy: "same-origin" },
    referrerPolicy: { policy: "no-referrer" }
  });

  // Restrictive Permissions-Policy (spec §Slice 1 controls). helmet 8.3.0
  // does not manage this header, so it is set explicitly on every response.
  app.addHook("onSend", async (_req, reply) => {
    reply.header("permissions-policy", "geolocation=(), camera=(), microphone=(), payment=()");
  });

  await app.register(rateLimit, {
    global: true,
    max: options.rateLimitMaxPerSecond ?? 200,
    timeWindow: "1 second",
    // v11 contract: the plugin THROWS the builder's return value, so the
    // app's error handler turns it into an RFC 9457 problem response.
    errorResponseBuilder: (_req, context) =>
      Object.assign(
        new Error(`rate limit: maximum ${context.max} requests per ${context.ttl} seconds`),
        { statusCode: 429 }
      )
  });

  // Unknown route → RFC 9457 problem (never fastify's default text error).
  app.setNotFoundHandler((req, reply) => {
    problem(reply, {
      type: "about:blank",
      title: "Not Found",
      status: 404,
      instance: req.url
    });
  });

  // All other failures → RFC 9457 problem; domain errors map to their
  // specified status codes, everything else is a 500 (no internals leak).
  app.setErrorHandler((err, req, reply) => {
    // fastify's JSON parser reports malformed bodies as SyntaxError with .body.
    if (err instanceof SyntaxError && "body" in err) {
      problem(reply, {
        type: "about:blank",
        title: "Bad Request",
        status: 400,
        detail: "malformed JSON body",
        instance: req.url
      });
      return;
    }
    const status = errorStatus(err);
    const detail = status === 500 ? undefined : err instanceof Error ? err.message : undefined;
    problem(reply, {
      type: "about:blank",
      title: errorTitle(status),
      status,
      ...(detail !== undefined ? { detail } : {}),
      instance: req.url
    });
  });

  // Liveness: no expensive checks (spec §API).
  app.get("/healthz", async (_req, reply) => {
    await reply.send({ status: "ok" });
  });

  // Prometheus exposition (spec §API; ADR-0026): live metrics when OTel is on,
  // an empty 200 when off. The handler writes directly to the raw response
  // (status + content-type + body), so we hijack Fastify — the same pattern as
  // the SSE /events route — instead of returning a body Fastify would serialize
  // (which would also set its own content-type). When OTel is off the adapter
  // returns no handler and the endpoint is present but inert, so the OpenAPI
  // path set is stable either way.
  app.get("/metrics", async (request, reply) => {
    const handler = options.metricsHandler;
    if (handler === undefined) {
      await reply.code(200).header("content-type", "text/plain").send("");
      return;
    }
    reply.hijack();
    handler(request.raw, reply.raw);
  });

  // Static OpenAPI document (hand-written in openapi.ts).
  app.get("/openapi.json", async (_req, reply) => {
    await reply.send(CASES_OPENAPI);
  });

  // @fastify/swagger in static mode: provides the `app.swagger()` document
  // from the hand-written spec (swagger-ui's declared dependency).
  // The cast is safe: openapi.test.ts validates the document against the
  // OpenAPI 3.1.1 schema with @readme/openapi-parser.
  type SwaggerStaticOptions = Extract<
    Parameters<typeof swagger>[1],
    { mode?: string; specification?: unknown }
  >;
  await app.register(swagger, {
    mode: "static",
    specification: { document: CASES_OPENAPI }
  } as unknown as SwaggerStaticOptions);

  // Swagger UI bound to the static document.
  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: { url: "/openapi.json" }
  });

  // Run endpoints: only when wired (the shell stays pure otherwise).
  let runRoutes: RunRoutesHandle | undefined;
  if (options.runRoutes !== undefined) {
    runRoutes = await registerRunRoutes(app, options.runRoutes);
  }

  return {
    app,
    drainRuns: () => (runRoutes !== undefined ? runRoutes.drainExecutions() : Promise.resolve())
  };
}
