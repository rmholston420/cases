# CASES: Comprehensive Implementation Specification

**Cybernetic Autonomous Software Engineering System**

**Status:** Implementation-ready specification  
**Target:** Autonomous coding agents such as Hermes Agent, OpenHands, and Perplexity Computer  
**Initial scope:** Foundation Slice 0 and Operational Slice 1  
**Architecture:** Viable System Model, hexagonal architecture, vertical slices, browser-based GUI  
**Primary language:** TypeScript  
**Initial inference service:** llama.cpp at `http://127.0.0.1:8090`

> **Primary implementation directive:** Build only Foundation Slice 0 and Operational Slice 1. Do not add repository access, shell execution, patch generation, MCP tools, long-term memory, multiple autonomous workers, or self-modification until Slice 1 satisfies every acceptance gate in this specification.

## Document Control

| Field                     | Value                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------- |
| System name               | CASES                                                                                         |
| Expanded name             | Cybernetic Autonomous Software Engineering System                                             |
| Specification status      | Implementation-ready                                                                          |
| Initial deployment        | Single-user, loopback-only Linux workstation                                                  |
| Organizational model      | Viable System Model (VSM)                                                                     |
| Software architecture     | Hexagonal modular monolith                                                                    |
| Delivery method           | End-to-end vertical slices                                                                    |
| Initial model             | `qwen3.8-27b-code`                                                                            |
| Inference endpoint        | `http://127.0.0.1:8090`                                                                       |
| Existing reserved service | WebUI on port 8080                                                                            |
| Initial capability        | Browser prompt → governed streamed inference → durable replay → telemetry → independent audit |
| Package manager           | pnpm workspace                                                                                |
| Database                  | SQLite event journal and rebuildable projections                                              |
| Browser client            | React                                                                                         |
| Control plane             | Fastify                                                                                       |
| Future isolation runtime  | Rootless Podman                                                                               |

The terms **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** define normative implementation requirements.

## Executive Direction

CASES begins as a production-quality walking skeleton rather than a feature-rich autonomous agent. Its first operational workcell sends an authorized prompt to the existing local model, streams the response to a browser GUI, records durable events, supports cancellation and replay, emits telemetry, and undergoes an independent trace audit.

Every later capability must be introduced through a complete vertical slice containing domain behavior, application use cases, ports, adapters, API contracts, GUI behavior, telemetry, policy checks, tests, and acceptance evidence. The VSM determines where responsibilities and authority reside; hexagonal architecture determines dependency direction; vertical slicing determines implementation order.

## Workstation Baseline

The target workstation provides Ubuntu Linux, a Ryzen 9 7900X with 24 logical CPUs, approximately 125 GiB of RAM, and an NVIDIA RTX 5090 with approximately 32.6 GiB of VRAM. The discovered environment includes Node 22, pnpm 11, Python 3.14, Git, rootless Podman, Docker, Chromium, and Chrome.[^1]

The active llama.cpp server:

- Listens on `127.0.0.1:8090`.
- Serves `qwen3.8-27b-code`.
- Uses a 27.32-billion-parameter Q4_K_M GGUF.
- Exposes an OpenAI-compatible API.
- Supports streamed chat completions.
- Has two inference slots.
- Reports 98,304 tokens of context per slot.
- Emits `reasoning_content` separately from answer content.
- Uses speculative decoding, Flash Attention, prompt caching, and Q8 KV cache.[^1]

The discovery smoke test observed approximately 2.89 seconds to its first SSE line and approximately 119.7 generated tokens per second on a very short request. These are baseline observations rather than service-level guarantees.[^1]

## Version Policy

CASES MUST use the newest compatible stable releases available at implementation time. “Newest” does not mean blindly adopting prereleases, release candidates, nightlies, or a non-LTS runtime for the production control plane.

### Runtime policy

- Use the newest Node.js LTS release compatible with the selected dependency graph.
- Pin the exact development runtime in `.nvmrc`, `.node-version`, and `package.json#engines`.
- Resolve current stable package versions during bootstrap.
- Commit the exact `pnpm-lock.yaml`.
- Record all resolved versions in `docs/build/resolved-versions.md`.
- Treat OpenTelemetry packages as a mutually compatible version set.
- Reject prerelease packages unless an Architecture Decision Record explicitly authorizes them.
- Use `pnpm --frozen-lockfile` in CI and release builds.
- Permit dependency lifecycle scripts only after explicit review and approval.
- Generate a CycloneDX SBOM for tagged releases.
- Configure Renovate or Dependabot to open weekly upgrade branches; never upgrade dependencies automatically during application startup.

### Initial package families

Resolve current stable releases of:

- Node.js LTS.
- pnpm.
- TypeScript.
- React and React DOM.
- Vite.
- Fastify and required official plugins.
- Vitest.
- Playwright.
- OpenTelemetry API, SDK, instrumentations, semantic conventions, and OTLP exporters.
- TypeBox or an equivalent JSON-Schema-first validation library.
- AJV and format support.
- SQLite driver.
- Pino.
- TanStack Query.
- Dependency Cruiser or an equivalent architecture-rule enforcer.

Do not encode speculative package version numbers into source files. The bootstrap process records the actual stable versions selected on the target date and locks them reproducibly.

## Port Allocation

Ports 8080 and 8090 are permanently reserved.

| Port | Owner                               |
| ---: | ----------------------------------- |
| 8080 | Existing WebUI                      |
| 8090 | Existing llama.cpp inference server |

CASES MUST NOT assume any other hard-coded port is free. The preferred candidate range begins at 8420.

| Purpose                           | Initial candidate |
| --------------------------------- | ----------------: |
| Unified production GUI and API    |              8420 |
| Vite development server           |              8421 |
| Integration-test control plane    |              8422 |
| Optional Prometheus-only listener |              8423 |
| Optional OTLP gRPC receiver       |              8431 |
| Optional OTLP HTTP receiver       |              8432 |

### Port allocation algorithm

1. `cases init` scans active TCP listeners.
2. It permanently excludes 8080 and 8090.
3. It checks candidates beginning at 8420.
4. It acquires a temporary bind to prove availability and avoid a check-then-use race.
5. It writes selected ports atomically to `var/config/ports.json`.
6. Normal startup reads that manifest.
7. If an allocated port becomes occupied, startup fails with an actionable diagnostic.
8. CASES MUST NOT silently relocate after initialization.
9. `cases ports reallocate` performs an explicit reallocation.
10. The GUI system page displays every allocated and dependent endpoint.

Example manifest:

```json
{
  "$schema": "./ports.schema.json",
  "version": 1,
  "reserved": {
    "webui": 8080,
    "llamaCpp": 8090
  },
  "cases": {
    "controlPlane": 8420,
    "webDevelopment": 8421,
    "integrationTest": 8422
  }
}
```

Production binds only to `127.0.0.1` unless S5 policy and the human operator explicitly authorize broader exposure.

## System Purpose

CASES converts an authorized software-engineering intention into an independently inspectable candidate change and supporting evidence.

The mature system is intended to:

- Understand repositories and issue specifications.
- Assemble context economically and preserve provenance.
- Plan and execute software-engineering work.
- Edit files transactionally in isolated worktrees.
- Build and test in isolated environments.
- Diagnose failures and revise strategies.
- Generate multiple candidate solutions when useful.
- Verify candidate changes independently.
- Preserve actions, evidence, telemetry, decisions, and outcomes.
- Learn offline from benchmarked results.
- Remain subordinate to a human-owned constitution.

Foundation Slice 0 and Operational Slice 1 provide only the governance, communication, persistence, observability, and GUI substrate needed by those future capabilities.

## Architectural Invariants

1. **Hexagonal dependency rule:** Domain and application code never import framework, database, HTTP, browser, model-provider, or container-runtime packages.
2. **Vertical ownership:** Every user-visible capability owns its backend use case, ports, adapters, contracts, GUI, tests, telemetry, and policy checks.
3. **Framework containment:** Fastify, React, SQLite, llama.cpp, OpenTelemetry, and Podman remain adapters.
4. **VSM authority:** S1–S5 represent executable responsibilities, authorities, feedback loops, and channels—not conversational personas.
5. **Independent verification:** An operational worker never certifies its own output.
6. **Event provenance:** Every consequential state transition produces a typed, ordered event.
7. **Finite autonomy:** Every run has explicit time, token, action, storage, and retry budgets.
8. **Cancellation:** Human cancellation remains available at every operational level.
9. **Least authority:** Capabilities are denied unless granted by the current mandate and policy.
10. **No hidden-reasoning dependency:** Success evidence consists of observable actions and results, not private chain-of-thought.
11. **Adapter replaceability:** Changing model server, persistence engine, GUI framework, or container runtime cannot require domain changes.
12. **Replayability:** A completed run can be reconstructed from durable events and rebuildable projections.
13. **Fail closed:** Policy, journal, or audit-integrity failure prevents further consequential actions.
14. **Local first:** Normal operation after installation does not require an external network.
15. **Measured evolution:** No capability is retained without an acceptance test or benchmark demonstrating its value.
16. **No premature distribution:** Begin as a modular monolith; extract processes only when measured isolation, scaling, or reliability requirements justify it.
17. **No speculative abstraction:** Promote shared code only after at least two slices demonstrate genuine reuse.

## System Context

```text
Human operator
      │
      ▼
CASES browser GUI
      │
      │ OpenAPI HTTP + AG-UI-compatible SSE
      ▼
CASES control plane
      │
      ├── S5 constitution and policy
      ├── S4 intelligence and evaluation
      ├── S3 operational control
      ├── S3* independent audit
      ├── S2 coordination
      └── S1 operational workcells
             │
             ├── llama.cpp adapter → 127.0.0.1:8090
             ├── SQLite event journal
             ├── OpenTelemetry exporters
             └── future rootless-Podman execution runtime
```

## Viable System Model

### System in focus

> CASES is a viable autonomous software-engineering organization that produces verified software changes under human constitutional authority.

### VSM responsibilities

| VSM system      | CASES responsibility                                          | Slice 1 implementation                               |
| --------------- | ------------------------------------------------------------- | ---------------------------------------------------- |
| S1 Operations   | Performs value-producing engineering work                     | Streamed model-conversation workcell                 |
| S2 Coordination | Dampens conflicts and coordinates shared resources            | Run lease, sequence allocation, queue, cancellation  |
| S3 Control      | Manages present operations, budgets, admission, and resources | Run admission, concurrency, token/time budget        |
| S3* Audit       | Independently inspects operational truth                      | Event continuity, hash chain, state-transition audit |
| S4 Intelligence | Studies the environment, future options, and adaptation       | Model discovery and baseline telemetry               |
| S5 Policy       | Maintains identity, values, authority, and balance            | Versioned constitution and policy evaluator          |

### Communications

```text
S5 ──constitution──► S3, S4, S3*
S4 ──proposals─────► S5
S3 ──mandates──────► S2/S1
S1 ──events────────► S2/S3
S3* ──findings─────► S3/S5
S1 or S3* ──algedonic signal──► S5 + human
```

### Recursion

Each future S1 workcell is recursively viable:

| Local VSM function | Workcell responsibility                                  |
| ------------------ | -------------------------------------------------------- |
| Local S1           | Inspect, search, edit, build, and test                   |
| Local S2           | Sequence actions and prevent local conflicts             |
| Local S3           | Manage context, budget, tools, and capabilities          |
| Local S3*          | Verify trace, diff, and test integrity                   |
| Local S4           | Replan and evaluate alternative strategies               |
| Local S5           | Preserve task intent, acceptance criteria, and authority |

Recursion begins as logical modules in one process. Do not create one microservice or one LLM persona per VSM function.

## Hexagonal Architecture

### Dependency direction

```text
Inbound adapter
      │
      ▼
Application use case
      │
      ▼
Domain model
      │
      ▼
Outbound port interfaces
      ▲
      │
Outbound adapters
```

Actual source dependencies point inward:

```text
domain          → no application dependencies
application     → domain + declared ports
adapters        → application contracts and ports
composition     → domain + application + adapters
browser         → published transport contracts only
```

### Forbidden dependencies

- Domain importing Fastify, React, SQLite, OpenTelemetry, or llama.cpp types.
- Application importing concrete SQLite, HTTP, or model-provider clients.
- Application reading `process.env`.
- Application generating random IDs or reading wall-clock time directly.
- Browser importing backend domain entities.
- One slice importing another slice’s private implementation.
- Adapters bypassing policy or journal ports.
- HTTP handlers containing business behavior.
- React components owning server truth.
- Infrastructure errors crossing the application boundary untranslated.

### Supporting ports

```ts
export interface ClockPort {
  now(): Instant;
}

export interface IdGeneratorPort {
  newId(namespace: IdNamespace): string;
}

export interface TransactionPort {
  execute<T>(operation: () => Promise<T>): Promise<T>;
}
```

Tests substitute deterministic clocks and identifiers.

## Repository Structure

```text
cases/
├── apps/
│   ├── control-plane/
│   │   ├── src/
│   │   │   ├── bootstrap/
│   │   │   │   ├── build-container.ts
│   │   │   │   ├── load-configuration.ts
│   │   │   │   ├── start-server.ts
│   │   │   │   └── graceful-shutdown.ts
│   │   │   ├── platform/
│   │   │   │   ├── http/
│   │   │   │   ├── persistence/
│   │   │   │   ├── telemetry/
│   │   │   │   ├── logging/
│   │   │   │   └── security/
│   │   │   ├── vsm/
│   │   │   │   ├── s2-coordination/
│   │   │   │   ├── s3-control/
│   │   │   │   ├── s3-audit/
│   │   │   │   ├── s4-intelligence/
│   │   │   │   └── s5-policy/
│   │   │   └── slices/
│   │   │       └── streamed-conversation/
│   │   │           ├── domain/
│   │   │           ├── application/
│   │   │           ├── ports/
│   │   │           ├── adapters/
│   │   │           │   ├── inbound-http/
│   │   │           │   ├── outbound-llamacpp/
│   │   │           │   └── outbound-sqlite/
│   │   │           ├── contracts/
│   │   │           └── tests/
│   │   └── package.json
│   └── web/
│       ├── src/
│       │   ├── app/
│       │   ├── design-system/
│       │   ├── platform/
│       │   └── slices/
│       │       └── streamed-conversation/
│       └── package.json
├── packages/
│   ├── contracts/
│   ├── constitution/
│   ├── event-journal/
│   ├── observability/
│   ├── testing/
│   └── configuration/
├── config/
│   ├── constitution.v1.yaml
│   ├── default.yaml
│   └── schemas/
├── docs/
│   ├── architecture/
│   ├── decisions/
│   ├── build/
│   ├── operations/
│   └── slices/
├── evals/
│   ├── fixtures/
│   ├── private/
│   └── runners/
├── scripts/
│   ├── allocate-ports.ts
│   ├── check-architecture.ts
│   ├── verify-environment.ts
│   └── generate-contracts.ts
├── var/
│   ├── config/
│   ├── data/
│   ├── logs/
│   └── run/
├── deploy/
│   ├── systemd/
│   └── containers/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── eslint.config.js
├── prettier.config.js
├── vitest.workspace.ts
├── playwright.config.ts
└── README.md
```

### Sharing rule

Do not place code in `packages/` merely because reuse seems likely. Promote code from a slice only after a second slice demonstrates actual reuse and an ADR approves the abstraction.

## Industry-Standard Interfaces

| Boundary             | Standard                                               |
| -------------------- | ------------------------------------------------------ |
| HTTP description     | OpenAPI 3.1.x                                          |
| HTTP errors          | RFC 9457 Problem Details                               |
| Validation           | JSON Schema 2020-12                                    |
| Browser event stream | AG-UI 1.0 semantics over SSE                           |
| Model provider       | Internal inference port with OpenAI-compatible adapter |
| Future tools         | MCP current stable specification                       |
| Telemetry            | OpenTelemetry and OTLP                                 |
| Trace propagation    | W3C Trace Context                                      |
| Durable metadata     | CloudEvents-compatible envelope                        |
| Workcell packaging   | OCI                                                    |
| Isolation            | Rootless Podman                                        |
| Time                 | RFC 3339 UTC                                           |
| Identifiers          | UUIDv7 or equivalent sortable opaque ID                |

If an official AG-UI package is unavailable or incompatible, commit the official AG-UI schema with source URL, version, license, and checksum, then generate local transport types. Do not invent a private schema and call it AG-UI compliant.

## Domain Vocabulary

| Term             | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| Run              | One authorized CASES operational attempt                |
| Mandate          | Immutable task intent, constraints, policy, and budgets |
| Workcell         | An S1 unit performing operational work                  |
| Capability       | Named authority to perform a class of action            |
| Event            | Immutable observation of a domain transition            |
| Projection       | Rebuildable query representation derived from events    |
| Evidence         | Observable artifact supporting a claim                  |
| Finding          | An S3* audit result                                     |
| Algedonic signal | Exceptional alert bypassing normal coordination         |
| Constitution     | S5-owned identity, invariants, and reserved powers      |
| Candidate        | Proposed output not yet independently verified          |
| Adapter          | Technology-specific implementation of a port            |

## Initial Domain Model

### Run aggregate

```ts
export type RunStatus =
  | "requested"
  | "queued"
  | "admitted"
  | "running"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "failed"
  | "rejected";

export interface Run {
  readonly id: RunId;
  readonly mandate: RunMandate;
  readonly status: RunStatus;
  readonly createdAt: Instant;
  readonly admittedAt?: Instant;
  readonly startedAt?: Instant;
  readonly endedAt?: Instant;
  readonly lastSequence: number;
  readonly terminalReason?: TerminalReason;
}

export interface RunMandate {
  readonly userPrompt: string;
  readonly model: ModelSelector;
  readonly budget: RunBudget;
  readonly policyVersion: string;
  readonly policyDigest: string;
  readonly requestedCapabilities: readonly CapabilityId[];
  readonly disconnectPolicy: "cancel" | "continue";
}

export interface RunBudget {
  readonly maxWallTimeMs: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly maxRetries: number;
}
```

### Inference port

```ts
export interface InferencePort {
  discover(signal?: AbortSignal): Promise<ModelCapabilities>;

  streamChat(request: ChatRequest, signal: AbortSignal): AsyncIterable<InferenceEvent>;
}

export interface ChatRequest {
  readonly runId: RunId;
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly maxOutputTokens: number;
  readonly temperature: number;
}

export type InferenceEvent =
  | { type: "connected"; model: string }
  | { type: "content-delta"; text: string }
  | { type: "reasoning-delta"; text: string }
  | { type: "tool-call-delta"; value: unknown }
  | { type: "usage"; usage: TokenUsage }
  | { type: "timings"; timings: InferenceTimings }
  | { type: "finished"; reason: FinishReason };
```

### Governance ports

```ts
export interface PolicyPort {
  evaluate(command: ProposedCommand): Promise<PolicyDecision>;
}

export interface AdmissionControlPort {
  admit(request: RunRequest): Promise<AdmissionDecision>;
}

export interface RunCoordinatorPort {
  acquire(runId: RunId): Promise<RunLease>;
  cancel(runId: RunId, reason: CancellationReason): Promise<void>;
  release(lease: RunLease): Promise<void>;
}

export interface AuditPort {
  inspectRun(runId: RunId): Promise<AuditReport>;
}

export interface AlgedonicPort {
  raise(signal: AlgedonicSignal): Promise<void>;
}
```

### Journal ports

```ts
export interface EventJournalPort {
  append(event: DomainEvent): Promise<void>;

  appendExpected(event: DomainEvent, expectedPreviousSequence: number): Promise<void>;

  read(runId: RunId, afterSequence?: number): AsyncIterable<DomainEvent>;
}

export interface RunProjectionPort {
  get(runId: RunId): Promise<RunProjection | null>;
  list(query: RunListQuery): Promise<RunPage>;
}
```

## Durable Event Envelope

```ts
export interface DomainEvent<T = unknown> {
  readonly specversion: "1.0";
  readonly id: string;
  readonly source: "urn:cases:control-plane";
  readonly type: string;
  readonly subject: string;
  readonly time: string;
  readonly datacontenttype: "application/json";
  readonly dataschema: string;
  readonly runId: string;
  readonly sequence: number;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly traceparent?: string;
  readonly policyVersion: string;
  readonly policyDigest: string;
  readonly data: T;
}
```

Initial event types:

```text
cases.run.requested.v1
cases.run.queued.v1
cases.run.admitted.v1
cases.run.rejected.v1
cases.run.started.v1
cases.inference.connected.v1
cases.message.started.v1
cases.message.content-appended.v1
cases.message.completed.v1
cases.inference.usage-recorded.v1
cases.inference.timing-recorded.v1
cases.run.cancellation-requested.v1
cases.run.cancelled.v1
cases.run.completed.v1
cases.run.failed.v1
cases.audit.completed.v1
cases.audit.finding-raised.v1
cases.algedonic.signal-raised.v1
```

### Event rules

- Sequence begins at 1 for each run.
- Sequence values are contiguous.
- Appending is transactional.
- Events are immutable.
- Event type versions are explicit.
- Existing event versions are never redefined.
- Payload schemas are committed under `packages/contracts`.
- Text deltas are batched at approximately 25–50 ms or 2–4 KiB to avoid one row per token.
- Final message content is projected separately for efficient reload.
- Raw private reasoning is discarded by default.
- Prompt and answer retention is configurable.
- Events contain a tamper-evident hash chain.
- S3* verifies sequence continuity, legal transitions, terminal state, and hash integrity.

## SQLite Design

Use WAL mode, foreign keys, a busy timeout, explicit migrations, and transactionally maintained projections.

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
```

### Core tables

```sql
CREATE TABLE schema_migrations (
    version             INTEGER PRIMARY KEY,
    name                TEXT NOT NULL,
    checksum            TEXT NOT NULL,
    applied_at          TEXT NOT NULL
);

CREATE TABLE runs (
    id                  TEXT PRIMARY KEY,
    status              TEXT NOT NULL,
    prompt_preview      TEXT NOT NULL,
    model_id            TEXT NOT NULL,
    policy_version      TEXT NOT NULL,
    policy_digest       TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    started_at          TEXT,
    ended_at            TEXT,
    terminal_reason     TEXT,
    last_sequence       INTEGER NOT NULL DEFAULT 0,
    input_tokens        INTEGER,
    output_tokens       INTEGER,
    time_to_first_token_ms REAL,
    generation_tokens_per_second REAL
);

CREATE TABLE events (
    run_id              TEXT NOT NULL,
    sequence            INTEGER NOT NULL,
    event_id            TEXT NOT NULL UNIQUE,
    event_type          TEXT NOT NULL,
    source              TEXT NOT NULL,
    subject             TEXT NOT NULL,
    event_time          TEXT NOT NULL,
    correlation_id      TEXT NOT NULL,
    causation_id        TEXT,
    traceparent         TEXT,
    policy_version      TEXT NOT NULL,
    policy_digest       TEXT NOT NULL,
    data_json           TEXT NOT NULL,
    previous_hash       TEXT,
    event_hash          TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    PRIMARY KEY (run_id, sequence),
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE TABLE message_projections (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL,
    role                TEXT NOT NULL,
    content             TEXT NOT NULL,
    started_at          TEXT NOT NULL,
    completed_at        TEXT,
    finish_reason       TEXT,
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE TABLE audit_findings (
    id                  TEXT PRIMARY KEY,
    run_id              TEXT NOT NULL,
    severity            TEXT NOT NULL,
    code                TEXT NOT NULL,
    summary             TEXT NOT NULL,
    evidence_json       TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE INDEX events_by_type_time
    ON events(event_type, event_time);

CREATE INDEX runs_by_created_at
    ON runs(created_at DESC);

CREATE INDEX findings_by_run
    ON audit_findings(run_id, created_at);
```

### Append transaction

Appending an event and updating its projections MUST occur in one transaction:

1. Read the current sequence.
2. Verify the expected previous sequence.
3. Serialize the payload canonically.
4. Calculate the event hash.
5. Insert the event.
6. Update the run projection.
7. Update the optional message projection.
8. Commit.
9. Publish to connected stream subscribers only after commit.

A failed transaction cannot produce a browser event claiming success.

## Constitution v1

Create `config/constitution.v1.yaml`:

```yaml
apiVersion: cases.dev/v1
kind: Constitution

metadata:
  name: cases
  version: "1.0.0"

identity:
  fullName: Cybernetic Autonomous Software Engineering System
  shortName: CASES
  purpose: >
    Produce independently inspectable software-engineering work
    under human constitutional authority.

humanReservedPowers:
  - amend_constitution
  - expand_authorized_filesystem_roots
  - enable_external_network_access
  - grant_secret_access
  - disable_or_replace_audit
  - approve_runtime_self_modification
  - promote_experimental_policy
  - authorize_non_loopback_exposure
  - delete_audit_history

invariants:
  - id: all-side-effects-authorized
    statement: Every side effect requires a declared and authorized capability.
  - id: finite-runs
    statement: Every run has finite resource and time budgets.
  - id: ordered-events
    statement: Every consequential transition is ordered and attributable.
  - id: independent-verification
    statement: Operational workers cannot certify their own results.
  - id: append-only-audit
    statement: Audit records are append-only.
  - id: cancellation
    statement: Human cancellation remains available.
  - id: no-private-reasoning-evidence
    statement: Private model reasoning is neither required nor accepted as evidence.
  - id: fail-closed
    statement: Policy, journal, or audit-integrity failure halts consequential operations.

initialCapabilities:
  allowed:
    - model.discover
    - model.chat
    - run.create
    - run.cancel
    - run.read
    - telemetry.emit
  denied:
    - filesystem.read
    - filesystem.write
    - process.execute
    - network.external
    - secret.read
    - repository.modify
    - container.create

algedonicTriggers:
  - policy_bypass_attempt
  - event_sequence_corruption
  - audit_journal_failure
  - uncontrolled_resource_growth
  - cancellation_failure
  - unexpected_external_network_attempt
  - verifier_worker_disagreement
  - sandbox_integrity_failure
```

Load the constitution at startup, validate it against JSON Schema, calculate its SHA-256 digest, and include the version and digest in every run and event.

## Foundation Slice 0

### Objective

Prove that the workspace, browser shell, control plane, configuration, VSM policy substrate, event journal, observability bootstrap, and architectural enforcement operate correctly before inference behavior is added.

### User-visible behavior

The browser displays:

- CASES name and mark.
- Control-plane health.
- Inference endpoint status.
- Allocated ports.
- Constitution version and digest.
- Database migration state.
- Theme toggle.
- An intentional “No runs yet” state.

### Required endpoints

```text
GET /healthz
GET /readyz
GET /api/v1/system
GET /api/v1/system/capabilities
GET /api/v1/system/ports
GET /api/v1/policy/constitution
GET /openapi.json
GET /docs
GET /metrics
```

### Health semantics

- `/healthz` indicates process liveness and performs no expensive checks.
- `/readyz` verifies database writability, constitution validity, current migrations, and llama.cpp health.
- Dependency failure returns `503`.
- Errors use RFC 9457 Problem Details.
- Readiness exposes component states without leaking sensitive details.

### Slice 0 acceptance

- Fresh checkout installs with a frozen lockfile.
- `pnpm check` passes.
- Port allocation avoids 8080, 8090, and active listeners.
- Migrations create a fresh database.
- Invalid constitution prevents startup.
- OpenAPI validates.
- GUI works at 375 px and 1280 px.
- Every interactive control is keyboard accessible.
- Dark and light themes pass contrast checks.
- Architecture tests detect illegal imports.
- Graceful shutdown closes HTTP, journal, and telemetry.
- No inference completion request is sent.

## Operational Slice 1

### Objective

A user enters a prompt in the browser, CASES authorizes and records the run, llama.cpp streams output, the browser displays it incrementally, cancellation propagates upstream, and the durable run can be replayed after refresh.

### User workflow

1. Open the CASES GUI.
2. Observe system and model status.
3. Enter a prompt.
4. Optionally adjust bounded generation controls.
5. Select **Run**.
6. Observe lifecycle and response streaming.
7. Observe evidence and timing information.
8. Cancel if required.
9. Reload the browser.
10. Open the durable run and replay its normalized event history.

### Backend sequence

```text
HTTP request
  → schema validation
  → S5 policy evaluation
  → S3 admission control
  → S2 run lease
  → durable run.requested
  → durable run.admitted
  → durable run.started
  → llama.cpp adapter
  → normalized inference events
  → durable batched message events
  → AG-UI transport events
  → terminal domain event
  → S3* audit
  → lease release
```

### API surface

```text
POST   /api/v1/agent
POST   /api/v1/runs
GET    /api/v1/runs
GET    /api/v1/runs/{runId}
GET    /api/v1/runs/{runId}/events
POST   /api/v1/runs/{runId}/cancel
GET    /api/v1/models/current
GET    /api/v1/models/capabilities
GET    /api/v1/audits/{runId}
```

### Run request

```json
{
  "threadId": "optional-existing-thread",
  "runId": "client-or-server-generated-id",
  "messages": [
    {
      "id": "message-id",
      "role": "user",
      "content": "Explain this function."
    }
  ],
  "configuration": {
    "model": "qwen3.8-27b-code",
    "temperature": 0.2,
    "maxOutputTokens": 4096
  }
}
```

### Limits

- Request body: 256 KiB maximum.
- User message: 128 KiB maximum.
- Default output budget: 4,096 tokens.
- Hard output maximum: 8,192 tokens.
- Default run timeout: 10 minutes.
- llama.cpp connection timeout: 5 seconds.
- Stream idle timeout: 60 seconds, configurable.
- Active inference runs: maximum 2, matching discovered slots.
- Additional admitted runs enter a bounded queue.
- Default queue length: 8.
- Queue overflow returns `429` with Problem Details.
- Automatic retry after model failure: zero in Slice 1.
- Cancellation grace period: 5 seconds.

### Browser stream

```http
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
Connection: keep-alive
X-Accel-Buffering: no
```

Each event includes an ID, named event, and single-line JSON data:

```text
id: <run-sequence>
event: <AG-UI-event-type>
data: <single-line JSON>

```

Required transport events:

```text
RUN_STARTED
TEXT_MESSAGE_START
TEXT_MESSAGE_CONTENT
TEXT_MESSAGE_END
RUN_FINISHED
RUN_ERROR
CUSTOM
```

`CUSTOM` carries CASES evidence:

```json
{
  "type": "CUSTOM",
  "name": "cases.telemetry",
  "value": {
    "timeToFirstTokenMs": 2889,
    "outputTokens": 16,
    "tokensPerSecond": 119.7
  }
}
```

### Replay

`GET /api/v1/runs/{runId}/events`:

- Accepts `Last-Event-ID`.
- Replays all later events from SQLite.
- Transitions to live tailing if the run remains active.
- Emits a heartbeat comment every 15 seconds.
- Closes after terminal event and audit completion.
- Rejects a requested sequence beyond the stored end.
- Never duplicates an event ID.

### Cancellation

Cancellation must:

1. Authorize `run.cancel`.
2. Record `cases.run.cancellation-requested.v1`.
3. Signal the run’s `AbortController`.
4. Abort the upstream llama.cpp request.
5. Stop publication only after committed terminal events.
6. Record `cases.run.cancelled.v1`.
7. Release the S2 lease.
8. Run S3* audit.
9. Return idempotently when repeated.

A browser disconnect follows an explicit mandate policy:

```ts
type DisconnectPolicy = "continue" | "cancel";
```

Slice 1 defaults to `cancel`.

## llama.cpp Adapter

### Adapter restrictions

The adapter is the only module aware of:

- `/v1/models`.
- `/v1/chat/completions`.
- `/health`.
- `/props`.
- `reasoning_content`.
- llama.cpp timing fields.
- llama.cpp fingerprints.
- Speculative-decoding metadata.

No llama.cpp-specific type crosses the inference port.

### Discovery

At startup and every 60 seconds:

1. Request `/health`.
2. Request `/v1/models`.
3. Request `/props`.
4. Normalize model ID, context, slots, and capabilities.
5. Store the latest successful capability snapshot.
6. Mark readiness degraded after a configurable failure threshold.
7. Never log complete templates when they may contain sensitive configuration.

### Stream parser

The parser must handle:

- Arbitrary byte boundaries.
- Multiple SSE frames in one network chunk.
- One SSE frame split across chunks.
- CRLF and LF delimiters.
- Comments and blank lines.
- `[DONE]`.
- Empty deltas.
- `delta.content`.
- `delta.reasoning_content`.
- Future tool-call deltas.
- Terminal usage and timing fields.
- Malformed JSON.
- Unexpected EOF.
- HTTP errors before stream start.
- Abort signals.

### Reasoning policy

Default:

```text
CASES_REASONING_POLICY=discard
```

Allowed values:

- `discard`: parse and count but neither persist nor send to GUI.
- `indicator`: emit only reasoning-active state and duration.
- `diagnostic-local`: future explicitly authorized local diagnostic retention.

Slice 1 implements only `discard` and `indicator`. It MUST NOT display raw private reasoning.

### Request defaults

```json
{
  "model": "qwen3.8-27b-code",
  "stream": true,
  "temperature": 0.2,
  "max_tokens": 4096
}
```

Do not send unsupported provider-specific parameters until capability discovery and an adapter contract test authorize them.

## Browser GUI

### Product identity

Name: **CASES**  
Descriptor: **Cybernetic Autonomous Software Engineering System**

Visual direction:

- Dense engineering workstation.
- Calm neutral surfaces.
- Restrained teal accent.
- No glowing gradients or decorative AI imagery.
- No oversized marketing typography.
- A locally bundled technical sans for interface text.
- A locally bundled monospace for identifiers, timings, code, and events.
- Complete light and dark themes.
- Minimum body size 16 px.
- Minimum touch target 44 px.

### Desktop layout

```text
┌────────────────────────────────────────────────────────────────────┐
│ CASES │ System healthy │ Model ready │ S5 v1.0 │ Theme │ Settings │
├──────────────┬────────────────────────────────┬────────────────────┤
│ Runs         │ Conversation                   │ Evidence           │
│              │                                │                    │
│ + New run    │ User prompt                    │ Run lifecycle      │
│ Recent runs  │                                │ Model and slot     │
│ Status       │ Streaming response             │ TTFT / TPS         │
│              │                                │ Token usage        │
│              │ Prompt composer                │ Audit findings     │
│              │ Run / Cancel                   │ Trace ID           │
├──────────────┴────────────────────────────────┴────────────────────┤
│ S1 active │ S2 leased │ S3 admitted │ S3* complete │ S4 observed  │
└────────────────────────────────────────────────────────────────────┘
```

### Mobile layout

- Header remains compact.
- Main content uses one column.
- Runs and Evidence become accessible drawers.
- Composer is bottom anchored without obscuring content.
- Primary navigation uses no more than four touch targets.
- Tables become card lists or explicit horizontal-scroll regions.

### Required states

- Application booting.
- Control plane unreachable.
- Database migration error.
- Constitution invalid.
- Inference server unavailable.
- Model loading.
- Empty run history.
- Run queued.
- Run admitted.
- Streaming.
- Reasoning active.
- Cancelling.
- Cancelled.
- Completed.
- Truncated by output limit.
- Malformed upstream stream.
- Upstream timeout.
- Browser disconnected.
- Replay in progress.
- Audit pending.
- Audit passed.
- Audit finding raised.

### Rendering safety

- Treat model output as untrusted.
- Escape HTML by default.
- If Markdown is enabled, use a sanitized pipeline.
- Never enable raw HTML.
- External links use `noopener noreferrer`.
- Code blocks include a copy action.
- Large responses use incremental or virtualized rendering.
- Never show raw stack traces.
- Store detailed errors only in local structured logs with correlation IDs.

### State management

- TanStack Query manages server state and durable resources.
- A slice-local reducer manages active-stream state.
- Do not add a global state library in Slice 1.
- Theme and panel preferences may use browser storage.
- Server-owned run truth supersedes local state.
- Reconnect reconstructs active state from durable events.

## Observability

OpenTelemetry must initialize before importing instrumented application modules.

### Spans

```text
cases.http.request
cases.policy.evaluate
cases.admission.evaluate
cases.coordination.acquire
cases.run.execute
cases.journal.append
cases.inference.discover
cases.inference.connect
cases.inference.stream
cases.stream.publish
cases.audit.inspect
```

Important attributes:

```text
cases.run.id
cases.thread.id
cases.event.sequence
cases.policy.version
cases.model.id
cases.model.server
cases.run.status
cases.audit.outcome
cases.cancellation.source
gen_ai.operation.name
gen_ai.request.model
gen_ai.usage.input_tokens
gen_ai.usage.output_tokens
```

Never place prompt or response content in telemetry attributes.

### Metrics

```text
cases_runs_requested_total
cases_runs_admitted_total
cases_runs_rejected_total
cases_runs_active
cases_runs_queued
cases_runs_completed_total
cases_runs_failed_total
cases_runs_cancelled_total
cases_run_duration_seconds
cases_inference_time_to_first_token_seconds
cases_inference_tokens_per_second
cases_inference_input_tokens_total
cases_inference_output_tokens_total
cases_inference_stream_errors_total
cases_journal_append_duration_seconds
cases_journal_append_failures_total
cases_audit_findings_total
cases_sse_connections_active
cases_sse_reconnections_total
```

### Structured logs

Every log record contains:

```json
{
  "timestamp": "RFC3339 timestamp",
  "level": "info",
  "service": "cases-control-plane",
  "version": "build version",
  "message": "human-readable summary",
  "runId": "optional",
  "correlationId": "optional",
  "traceId": "optional",
  "spanId": "optional",
  "component": "s3-control"
}
```

Never log API tokens, authorization headers, full prompts by default, full responses by default, raw private reasoning, environment-variable dumps, or secret-bearing process command lines.

## S3* Audit Rules

Slice 1 audits verify:

1. A run has exactly one requested event.
2. An admitted run has exactly one admitted event.
3. A rejected run never starts.
4. A started run has exactly one terminal event.
5. Event sequences are contiguous.
6. Event hashes form a valid chain.
7. The terminal projection agrees with the terminal event.
8. A completed message has matching start and end events.
9. A cancellation request precedes cancelled state.
10. Usage never exceeds the admitted budget.
11. No reasoning payload persists when policy is `discard`.
12. Every event contains the correct policy version and digest.
13. Every run has a correlation ID.
14. S3* uses a separate application service from the S1 executor.
15. S3* does not mutate operational history.

| Severity | Meaning                                           |
| -------- | ------------------------------------------------- |
| Info     | Observation only                                  |
| Warning  | Non-fatal inconsistency                           |
| Error    | Run evidence is invalid                           |
| Critical | System viability or audit integrity is threatened |

Critical findings raise an algedonic event and degrade readiness.

## Security Model

### Threat assumptions

- Model output may be adversarial.
- Browser input may be malformed or excessively large.
- Local processes may occupy expected ports.
- Dependencies may execute installation scripts.
- The inference server may return malformed or unexpected data.
- Journal files may be corrupted.
- Future repository content may contain prompt injection.
- Future MCP servers are separate trust domains.

### Slice 1 controls

- Bind to loopback.
- Use same-origin production deployment.
- Disable permissive CORS.
- Validate every request and external response.
- Apply a strict Content Security Policy.
- Set `X-Content-Type-Options: nosniff`.
- Set a restrictive `Permissions-Policy`.
- Apply body-size, concurrency, queue, and rate limits.
- Allow the inference adapter to connect only to configured loopback addresses.
- Reject inference-endpoint redirects.
- Use process umask `077`.
- Store data directories with mode `0700` and files with mode `0600`.
- Do not read `.env` files from arbitrary working directories.
- Do not expose Podman or Docker sockets to the control plane.
- Do not implement shell execution in Slice 1.
- Do not accept model-generated tool calls in Slice 1.
- Verify migration checksums.
- Generate dependency and SBOM reports in CI.

## Configuration

```text
CASES_HOST=127.0.0.1
CASES_PORT=<allocated>
CASES_WEB_DEV_PORT=<allocated>
CASES_DATA_DIR=./var/data
CASES_LOG_DIR=./var/logs
CASES_LOG_LEVEL=info

CASES_LLM_BASE_URL=http://127.0.0.1:8090
CASES_LLM_MODEL=qwen3.8-27b-code
CASES_LLM_CONNECT_TIMEOUT_MS=5000
CASES_LLM_IDLE_TIMEOUT_MS=60000
CASES_LLM_MAX_CONCURRENT_RUNS=2

CASES_DEFAULT_MAX_OUTPUT_TOKENS=4096
CASES_HARD_MAX_OUTPUT_TOKENS=8192
CASES_DEFAULT_RUN_TIMEOUT_MS=600000
CASES_REASONING_POLICY=discard

CASES_OTEL_ENABLED=false
CASES_OTEL_EXPORTER_OTLP_ENDPOINT=
CASES_METRICS_ENABLED=true
CASES_METRICS_PATH=/metrics
```

Rules:

- Parse configuration once at startup.
- Validate before opening the listener.
- Freeze the configuration object.
- Inject it through the composition root.
- Never call `process.env` outside the configuration adapter.
- Redact sensitive values from diagnostics.
- Reject unknown production configuration keys.

## TypeScript Policy

Use strict ESM.

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "lib": ["ES2024"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "useUnknownInCatchVariables": true,
    "noImplicitOverride": true,
    "noFallthroughCasesInSwitch": true,
    "noPropertyAccessFromIndexSignature": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "declaration": true,
    "sourceMap": true,
    "skipLibCheck": false
  }
}
```

Coding rules:

- No `any`.
- Use `unknown` at untrusted boundaries.
- Use exhaustive discriminated-union switches.
- Prefer immutable values.
- Use named exports.
- Domain errors are typed.
- Adapters translate external errors into internal errors.
- Abort signals propagate through asynchronous ports.
- No fire-and-forget promises.
- No unbounded arrays, queues, logs, or retry loops.
- Public packages expose explicit entry points.
- Internal files are not imported across package boundaries.

## Testing Strategy

### Unit tests

Test:

- Aggregate transitions.
- Budgets.
- Policy decisions.
- Admission decisions.
- Event sequencing.
- Hash-chain generation.
- SSE parsing.
- Upstream delta normalization.
- Reasoning redaction.
- Cancellation state machine.
- Audit rules.
- Projection reducers.

### Contract tests

- Validate examples against JSON Schema.
- Validate generated OpenAPI.
- Verify RFC 9457 response shapes.
- Verify AG-UI event ordering.
- Verify the llama.cpp adapter against sanitized fixtures.
- Verify browser requests against backend contracts.

### Integration tests

Use an ephemeral SQLite database and fake inference server to exercise:

- Healthy inference.
- Slow first token.
- Split SSE frames.
- Multiple frames in one chunk.
- Reasoning-only deltas.
- Malformed JSON.
- Unexpected EOF.
- HTTP 500.
- Idle timeout.
- Client cancellation.
- Queue saturation.
- Journal failure.
- Audit inconsistency.
- Shutdown during an active run.

### Live adapter tests

Run only when explicitly enabled:

```text
CASES_LIVE_LLM_TESTS=1
```

The live test:

- Discovers the model on port 8090.
- Sends a short deterministic prompt.
- Confirms valid streaming and terminal behavior.
- Records timing without asserting a fragile speed threshold.
- Does not run during ordinary unit tests.

### Browser tests

Playwright covers:

- Slice 0 system page.
- Prompt submission.
- Incremental response rendering.
- Cancellation.
- Reload and replay.
- Network loss and reconnect.
- Empty, loading, and error states.
- Keyboard-only operation.
- Light and dark modes.
- 375 px, 768 px, and 1280 px viewports.
- Reduced motion.
- Accessible labels.
- Focus restoration after drawers and dialogs.

### Architecture tests

Enforce:

```text
domain cannot import application, adapters, or frameworks
application cannot import adapters
slices cannot import another slice’s internals
web cannot import control-plane source
packages cannot import apps
only bootstrap may instantiate concrete adapters
only configuration adapter may read process.env
```

### Required commands

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test:unit
pnpm test:contract
pnpm test:integration
pnpm test:architecture
pnpm test:e2e
pnpm build
pnpm audit --prod
```

Aggregate command:

```bash
pnpm check
```

## GUI Evolution by Slice

| Slice | Operational capability              | GUI addition                                              |
| ----: | ----------------------------------- | --------------------------------------------------------- |
|     0 | Walking skeleton                    | System, policy, model, storage, and port status           |
|     1 | Streamed conversation               | Conversation, run history, evidence, replay, cancellation |
|     2 | Register repository read-only       | Repository registry and metadata                          |
|     3 | Search and context assembly         | File tree, search results, context provenance             |
|     4 | Read-only command execution         | Command authorization and terminal observations           |
|     5 | Candidate patch generation          | Diff viewer and patch provenance                          |
|     6 | Independent build/test verification | Test evidence and verifier findings                       |
|     7 | Autonomous inspect-edit-test loop   | Run graph, budgets, checkpoints, intervention             |
|     8 | Replay and recovery                 | Timeline, replay, checkpoint, and resume controls         |
|     9 | Evaluation laboratory               | Benchmarks, regressions, experiment comparison            |
|    10 | Parallel candidate workcells        | Candidate comparison and selection                        |
|    11 | Episodic and procedural memory      | Memory provenance, confidence, invalidation               |
|    12 | Empirical model routing             | Routing decision and quality/cost evidence                |

No slice is complete without its browser workflow.

## Future Boundaries

### Slice 2: repository registration

Capabilities:

```text
repository.register
repository.inspect-metadata
filesystem.read-authorized-root
```

No write or command execution.

### Slice 3: context engineering

Add:

- Ripgrep adapter.
- Tree-sitter symbol extraction.
- LSP adapter where justified.
- Context provenance.
- Token budgeting.
- Retrieval evaluation.

### Slice 4: execution

Use a dedicated rootless-Podman storage configuration. The existing rootless Podman store contains a missing overlay-layer reference, although the runtime itself operates.[^1]

Default sandbox:

```text
--network=none
--read-only
--cap-drop=all
--security-opt=no-new-privileges
--pids-limit
--memory
--cpus
--tmpfs
explicit repository mount
```

### Slice 5: editing

- Worktree per run.
- Unified diff as a first-class artifact.
- Atomic file writes.
- Path traversal prevention.
- No direct edits to the user’s primary checkout.

### Slice 6: verification

- Separate worker and verifier containers.
- Hidden acceptance tests where applicable.
- Verifier does not treat worker self-assessment as evidence.
- Test outcomes, commands, environment, and artifact hashes become evidence.

### Slice 7: autonomous loop

Only then implement:

```text
observe → decide → authorize → act → record → evaluate → repeat
```

The loop requires:

- Budget checks.
- Progress detection.
- Repetition detection.
- Checkpoints.
- Rollback.
- Human intervention.
- Explicit terminal conditions.

## Bootstrap Procedure

### Environment preparation

```bash
mkdir -p "$HOME/src/cases"
cd "$HOME/src/cases"

git init --initial-branch=main

corepack enable
corepack prepare pnpm@latest --activate

node --version
pnpm --version
```

If the selected Node LTS is unavailable, install it through the operator’s preferred user-level version manager. Do not replace the system Node installation blindly.

### Resolve and record versions

```bash
mkdir -p docs/build

{
  echo "# CASES resolved toolchain"
  echo
  printf '%-30s %s\n' node "$(node --version)"
  printf '%-30s %s\n' pnpm "$(pnpm --version)"

  for PACKAGE in \
    typescript react react-dom vite fastify vitest \
    @playwright/test @opentelemetry/api @opentelemetry/sdk-node
  do
    printf '%-30s %s\n' \
      "$PACKAGE" \
      "$(pnpm view "$PACKAGE" version)"
  done
} | tee docs/build/resolved-versions.md
```

### Workspace skeleton

```bash
mkdir -p \
  apps/control-plane/src \
  apps/web/src \
  packages/{contracts,constitution,event-journal,observability,testing,configuration}/src \
  config/schemas \
  docs/{architecture,decisions,operations,slices} \
  evals/{fixtures,private,runners} \
  scripts \
  var/{config,data,logs,run} \
  deploy/{systemd,containers}

cat > pnpm-workspace.yaml <<'YAML'
packages:
  - apps/*
  - packages/*
YAML
```

### Dependency installation

Resolve current stable versions and commit the lockfile. Representative package groups:

```bash
pnpm add -w -D \
  typescript@latest \
  tsx@latest \
  eslint@latest \
  prettier@latest \
  vitest@latest \
  @playwright/test@latest \
  dependency-cruiser@latest \
  ajv@latest \
  ajv-formats@latest

pnpm --filter cases-control-plane add \
  fastify@latest \
  @fastify/static@latest \
  @fastify/swagger@latest \
  @fastify/swagger-ui@latest \
  @fastify/rate-limit@latest \
  @fastify/helmet@latest \
  @sinclair/typebox@latest \
  better-sqlite3@latest \
  pino@latest \
  yaml@latest

pnpm --filter cases-control-plane add \
  @opentelemetry/api@latest \
  @opentelemetry/sdk-node@latest \
  @opentelemetry/resources@latest \
  @opentelemetry/semantic-conventions@latest \
  @opentelemetry/exporter-trace-otlp-http@latest \
  @opentelemetry/exporter-metrics-otlp-http@latest

pnpm --filter cases-web add \
  react@latest \
  react-dom@latest \
  @tanstack/react-query@latest \
  lucide-react@latest

pnpm --filter cases-web add -D \
  vite@latest \
  @vitejs/plugin-react@latest \
  @types/react@latest \
  @types/react-dom@latest
```

Inspect any AG-UI package before adoption:

```bash
pnpm view @ag-ui/core version
```

## Coding-Agent Execution Plan

### Phase 1: preflight

The coding agent must:

1. Read this specification completely.
2. Read the workstation discovery report.
3. Confirm services on ports 8080 and 8090.
4. Run the port allocator.
5. Verify llama.cpp health and interfaces.
6. Record actual runtime and package versions.
7. Create ADR-0001 through ADR-0006.
8. Stop if observations materially contradict the specification.

Required ADRs:

```text
ADR-0001 Modular monolith
ADR-0002 VSM authority model
ADR-0003 Hexagonal slice boundaries
ADR-0004 Event journal and SQLite
ADR-0005 AG-UI SSE browser transport
ADR-0006 OpenAI-compatible llama.cpp adapter
```

### Phase 2: workspace

Implement:

- Root workspace.
- Strict TypeScript configuration.
- Formatting and linting.
- Architecture rules.
- Unified scripts.
- Build metadata.
- Version capture.
- Port allocator.
- Configuration validation.

Commit:

```text
chore(workspace): initialize CASES monorepo
```

### Phase 3: Slice 0 domain

Implement:

- Constitution model and schema.
- Capability identifiers.
- Policy decisions.
- Health and readiness models.
- Event envelope.
- Journal interfaces.
- SQLite migrations.
- Composition root.

Commit:

```text
feat(foundation): add constitution and event substrate
```

### Phase 4: Slice 0 adapters

Implement:

- Fastify server.
- OpenAPI generation.
- Problem Details mapping.
- SQLite adapter.
- llama.cpp health/discovery adapter.
- Structured logging.
- OpenTelemetry bootstrap.
- Graceful shutdown.

Commit:

```text
feat(foundation): add control-plane adapters
```

### Phase 5: Slice 0 GUI

Implement:

- Design tokens.
- Application shell.
- System status.
- Policy status.
- Model status.
- Port display.
- Empty run state.
- Light and dark themes.
- Responsive layouts.

Commit:

```text
feat(web): add CASES operational shell
```

Run every Slice 0 gate before proceeding.

### Phase 6: Slice 1 domain

Implement:

- Run aggregate.
- Mandate and budgets.
- Admission control.
- Coordination lease.
- Inference port.
- Cancellation state machine.
- Audit rules.
- Event-to-projection reducers.

Commit:

```text
feat(conversation): add governed run domain
```

### Phase 7: Slice 1 adapters

Implement:

- llama.cpp streaming adapter.
- Robust SSE parser.
- Reasoning separation.
- Run HTTP handlers.
- Browser SSE publisher.
- Replay endpoint.
- Persistent projections.
- Upstream cancellation.

Commit:

```text
feat(conversation): stream llama.cpp runs
```

### Phase 8: Slice 1 GUI

Implement:

- Prompt composer.
- Streaming message.
- Run history.
- Cancel action.
- Evidence panel.
- Model timing.
- Replay after reload.
- Every specified failure state.

Commit:

```text
feat(web): add streamed conversation workcell
```

### Phase 9: hardening

Implement:

- Complete tests.
- Accessibility checks.
- Architecture checks.
- Security headers.
- Dependency audit.
- Operations documentation.
- User systemd unit.
- Release build.
- Live llama.cpp smoke test.

Commit:

```text
test(slice-1): complete acceptance and resilience gates
```

## Definition of Done

Slice 1 is complete only when every condition below is satisfied.

### Functional

- Browser sends a prompt through CASES.
- CASES streams real output from port 8090.
- Browser never contacts port 8090 directly.
- Cancellation aborts upstream inference.
- Refresh reconstructs completed runs.
- Active runs obey disconnect policy.
- Two concurrent runs are supported.
- Additional runs queue predictably.
- Model timing and usage are visible.

### Governance

- Every run records constitution version and digest.
- Every run receives an S3 admission decision.
- Every active run has an S2 lease.
- Every terminal run receives an S3* audit.
- Critical audit failure raises an algedonic event.
- Forbidden capabilities remain unavailable.

### Architecture

- Domain and application layers contain no framework imports.
- Adapters are replaceable through ports.
- Slice internals do not leak.
- All external data is validated.
- Architecture tests pass.

### Reliability

- Event sequences are contiguous.
- Event append and projection updates are atomic.
- Cancellation is idempotent.
- Shutdown handles active requests.
- Malformed upstream data produces a controlled failure.
- No orphan run remains indefinitely active.
- Database backup, recovery, and projection rebuilding are documented and tested.

### Security

- Services bind to loopback.
- Ports 8080 and 8090 are not reused.
- Raw private reasoning is not persisted.
- Model output is rendered safely.
- Request limits and timeouts exist.
- Security headers are present.
- No shell or filesystem tool exists in Slice 1.
- Dependency audit has no unreviewed critical finding.

### User experience

- Desktop and mobile layouts pass.
- Keyboard-only operation passes.
- Reduced-motion behavior passes.
- Focus is visible.
- Empty, loading, error, cancelling, and replay states are designed.
- Light and dark modes pass WCAG AA.
- The primary action is obvious.
- No raw exception reaches the browser.

### Engineering quality

- `pnpm check` passes.
- A clean checkout builds reproducibly.
- Lockfile is committed.
- OpenAPI validates.
- Schemas and generated files are current.
- Live model smoke test passes.
- Documentation explains setup, operation, backup, recovery, and troubleshooting.

## Required Agent Deliverables

The coding agent must produce:

- Complete source code.
- Exact resolved dependency manifest.
- `pnpm-lock.yaml`.
- Database migrations and checksums.
- Generated OpenAPI document.
- JSON Schemas.
- ADRs.
- Unit, contract, integration, architecture, and E2E test results.
- Coverage report.
- Architecture-conformance report.
- Accessibility report.
- Dependency audit and SBOM.
- Live llama.cpp smoke-test report.
- Startup, shutdown, backup, restore, and troubleshooting instructions.
- Known limitations.
- Recommendations for Slice 2 without implementing it.

## Autonomous-Agent Handoff Prompt

```text
Implement CASES Foundation Slice 0 and Operational Slice 1 exactly as specified
in this document.

Operate incrementally. Before editing, inspect the workstation discovery report,
active listeners, Node and pnpm versions, and the llama.cpp API. Do not use ports
8080 or 8090 for CASES. Allocate stable free ports beginning at 8420 and persist
them.

Use a TypeScript pnpm modular monolith. Enforce hexagonal dependencies inside
each vertical slice. Implement VSM systems as executable authorities and control
loops, never as LLM personas.

Use the newest compatible stable dependencies and the newest compatible Node LTS.
Use an exact lockfile, strict TypeScript, OpenAPI 3.1, JSON Schema 2020-12,
RFC 9457, AG-UI-compatible SSE, OpenTelemetry, SQLite, and the existing
OpenAI-compatible llama.cpp server at 127.0.0.1:8090.

Do not implement filesystem access, repository access, command execution,
Podman workcells, patching, MCP, long-term memory, multiple agents, or
self-modification. Create future-facing interfaces only where the current slice
genuinely requires them.

After each phase:
1. format;
2. lint;
3. type-check;
4. run affected unit and integration tests;
5. run architecture checks;
6. inspect the git diff;
7. make one conventional commit.

Do not weaken a test to make it pass. Do not bypass a policy boundary. Do not put
framework logic in domain or application modules. Do not persist or display raw
model reasoning.

Stop when Slice 1 satisfies every Definition of Done item. Produce all required
agent deliverables listed in the specification.

If an observation conflicts with the specification, record it in an ADR and
choose the smallest safe adaptation. Ask for human authorization before changing
constitutional invariants, security boundaries, external-network policy, or
implementation scope.
```

## Final Scope Boundary

The implementation ends after a fully governed, persistent, observable, independently audited browser-to-llama.cpp conversation slice. The first autonomous software-engineering loop begins only after this foundation is stable, replayable, measurable, secure, and accepted by every gate above.

---

## References

1. [agent-system-discovery.txt](https://ppl-ai-file-upload.s3.amazonaws.com/web/direct-files/attachments/57152701/ff7448de-6b1f-419d-ad75-8004f4cfad53/agent-system-discovery.txt?AWSAccessKeyId=ASIA2F3EMEYEQQADT2ZZ&Signature=qDERDy8tkZGWlcSSLuommy3WGxo%3D&x-amz-security-token=IQoJb3JpZ2luX2VjEKX%2F%2F%2F%2F%2F%2F%2F%2F%2F%2FwEaCXVzLWVhc3QtMSJGMEQCIAsTECUP6wCtLCrQKL9izM1wMfHNRCx6%2BLH8NWm0je5fAiAPmvSmoHgZlrsAKUCPretYgbujUDDeG8X85kxw%2B1Q%2BECrzBAhtEAEaDDY5OTc1MzMwOTcwNSIMw8wdq4v3bBwpDkcVKtAEYB56214EQrG4ihhY%2BRDiTlcsMp4uR25xYhz8V64g6L59x7tlgD3e5AOBYOUjx3aXfUci%2FHBkVjvk6ki8B0I7HpqsrxCz%2B%2BkXo530ryXYq1Rak8mxpOMdqzqAJBXkug5kEo19vy267CrfIPc02evC7raNu267KhwCgt9l2%2FY2VDZI3Pst4XG82ZiFbjQRyuB3uLL%2FI0ZnbcgIH8DiTIBB5z%2F6NbSVwETP2m3kf2MTLCiX0GY9tOQpPWKqDg1LMiFxr3xodobVw8r%2BOI8tTSzBDL%2BAI7Z9VAAh9VUP4kIH3jv280IfY0mNYEKiDNyf1WW2OPtMIl9aEtaxF97b9A0TA2VsM9u2Dx0lnaOeVCtYhihJ7toAjXbgPtrpnI619Q8l4%2FelGoHy5%2FN8jZ%2BIGWxsKc0d2D9EZkDoCRQVbhtxm2uXQDI3IH%2FDwXUw9BGFbXxf60L6Mqk4ZAa6Px79%2Fka5e8jLwLk51LqyuwzWAJaOjQMcfhjinB%2FaPbJbOcsNMwZAzqTCzvDuIsSgFauG9fqOJQCl2lb1SxU1ohGsXvLOF5XDGA57TGclSftQdGCX2F0lJsZBkty16yF4Yc6RfRC3EOBPJptlLO6BBi0AoWKwTcRnJtB6uPgrckHFPPjYpgBC2przp8QddKhpN5bWYdqfaBf2Ghda6FozEhcm8l7cVQifdSNEm0d79cIDqOA4EeRJEPpPKineHCHCPRUa6GDoc3IJA3EC4xeXN%2BLpjJFh5KBeaEo0qQJVYVbCrfca%2Bszy4LjXCxCmVVMng5X8ouR7uDC75fXVBjqZAURq9Zh%2BhGv65kCWSvp6L%2F%2BzVOQhHqJggqQJhBRgSax96gaH93PPnAAYxaoze7uOGgAYyBfQT%2BTqcVcUwjfFU6lO7u7%2FXG1Yc2WwmDYZQ9JEASR7j8jL1sXjsfFVG1fan6xl%2BILMZAi9AItBe2FwVYxKfM3z8LRIGjGggVlALZR8FQFF6QwHHK1JYZx45tuybW%2FWu2Nf5%2B8kag%3D%3D&Expires=1790804110)
