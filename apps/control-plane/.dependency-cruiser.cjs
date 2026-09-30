/**
 * CASES architecture rules — hexagonal boundaries (ADR-0003).
 * Run with: pnpm check:architecture
 *
 * Slice layout: src/slices/<name>/{domain,application,ports,adapters}
 * Layering:  domain (pure) ← application (use cases) ← ports (interfaces)
 *            adapters (framework implementations, depend outward)
 * Only src/bootstrap/ wires concrete adapters to ports.
 */
const SLICE = "^src/slices/[^/]+";
const CORE = `${SLICE}/(domain|application|ports)/.*`;
const DOMAIN = `${SLICE}/domain/.*`;

const FRAMEWORK =
  "^(fastify|@fastify/.*|pino|better-sqlite3|ajv|ajv-formats|yaml|uuidv7|@opentelemetry/.*|@ag-ui/.*|@cases/observability)$";

const NODE_BUILTIN =
  "^(node:.*)|(fs|fs/promises|path|os|net|http|http2|https|child_process|cluster|dgram|dns|readline|stream|stream/promises|tls|url|crypto|worker_threads|perf_hooks|process|events|util|buffer|assert|assert/strict|tty|v8|zlib|async_hooks|diagnostics_channel|trace_events|wasi)$";

module.exports = {
  forbidden: [
    {
      name: "domain-is-pure-no-builtin",
      comment: "Domain layer must not import Node builtins",
      from: { path: DOMAIN },
      to: { path: NODE_BUILTIN }
    },
    {
      name: "domain-is-pure-no-package",
      comment: "Domain layer must not import any external package",
      from: { path: DOMAIN },
      to: {
        path: "^[^./]",
        pathNot: `^${SLICE}/domain/`,
        pathNotMatch: ""
      }
    },
    {
      name: "domain-only-own-domain",
      comment: "Domain layer imports only its own domain directory",
      from: { path: DOMAIN },
      to: {
        path: `^${SLICE}/`,
        pathNot: `^${SLICE}/domain/`
      }
    },
    {
      name: "application-no-adapters",
      comment: "Application layer depends on ports, never on concrete adapters",
      from: { path: `${SLICE}/application/.*` },
      to: { path: `^${SLICE}/(adapters)/.*` }
    },
    {
      name: "core-no-framework",
      comment: "domain/application/ports must not import framework packages",
      from: { path: CORE },
      to: { path: FRAMEWORK }
    },
    {
      name: "only-bootstrap-wires-adapters",
      comment: "Only bootstrap may import concrete slice adapters",
      from: {
        path: `^src/(?!bootstrap/)`
      },
      to: { path: `^${SLICE}/adapters/.*` }
    },
    {
      name: "no-cross-slice-internals",
      comment: "Cross-slice access only through a slice's public index",
      from: { path: `${SLICE}/(domain|application|ports)/.*` },
      to: {
        path: `${SLICE}/(adapters|infrastructure)/.*`
      }
    },
    {
      name: "no-circular-dependencies",
      from: {},
      to: { circular: true }
    }
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    tsPrefer: "resolution",
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "types", "node"]
    }
  }
};
