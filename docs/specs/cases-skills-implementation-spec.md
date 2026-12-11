# CASES Skills System: Agent-Executable Implementation Specification

**Document status:** Normative implementation specification  
**Target:** CASES (Cybernetic Autonomous Software Engineering System)  
**Audience:** Autonomous coding agents, maintainers, reviewers, and security auditors  
**Architecture:** Hexagonal, local-first, event-driven, policy-enforced, content-addressed  
**Implementation sequence:** Vertical slices; each slice must leave the repository runnable and tested

## 1. Mission

Implement a universal, distilled, axiomatized, and self-improving skills subsystem for CASES. The subsystem must:

- Import skills and related artifacts from Agent Skills, Hermes Agent, OpenHands, Claude Code, GitHub Copilot, Gemini CLI, Cursor, Cline, Roo Code, `AGENTS.md`, MCP, and OpenAPI.
- Preserve every imported package as an immutable, content-addressed source artifact.
- Normalize foreign formats into a typed CASES Skill Intermediate Representation (CSIR).
- Distill normalized skills into minimal CASES Structured Language (CASE-SL) without losing required behavior, safety constraints, activation boundaries, or verification paths.
- Bind Distilled Skills to CASES axioms, policies, typed interfaces, capability grants, workflow semantics, evaluators, evidence, and rollback behavior to produce Axiomatized Skills.
- Compile each invocation into an immutable Execution Plan.
- Execute instructions, scripts, tools, delegated agents, and composite workflows in policy-controlled sandboxes.
- Learn from execution traces by generating candidate Distilled Skills or candidate patches.
- Prevent autonomous candidates from directly modifying active, imported, bundled, policy, evaluator, or user-owned artifacts.
- Evaluate candidates against baselines, transfer cases, adversarial cases, cost limits, and safety invariants before canary or active promotion.
- Preserve complete provenance and permit immediate rollback and revocation.

Agent Skills is the interoperability baseline: a skill directory contains a required `SKILL.md` with YAML frontmatter and may contain scripts, references, and assets. Its progressive-disclosure model loads metadata first, instructions on activation, and resources only when needed.[cite:6][cite:181] CASES must implement this format faithfully but must not treat its intentionally lightweight metadata as the complete internal security or execution model.

## 2. Normative vocabulary

The terms **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **MAY**, and **OPTIONAL** are normative.

- **Foreign Package:** Original bytes obtained from an external source.
- **Universal Skill:** Faithful normalized representation of a foreign or native portable skill.
- **Distilled Skill:** Controlled-loss, evidence-grounded procedural projection optimized for model context.
- **Axiomatized Skill:** Distilled procedure bound to enforceable CASES contracts, policy, capabilities, evidence, and recovery semantics.
- **Execution Plan:** Fully resolved immutable representation of one skill invocation.
- **Capability:** Typed authority to perform an effect.
- **Tool:** Typed callable function or service.
- **Context:** Declarative information made available to an agent.
- **Policy:** Non-bypassable decision logic enforced outside model instructions.
- **Workflow:** Explicit graph of skills, tools, agents, checks, gates, loops, joins, and compensation.
- **Candidate:** Non-active derived artifact undergoing validation.
- **Promotion:** Atomic reassignment of a lifecycle alias such as `canary` or `active`.
- **Evidence:** Immutable artifact or assertion produced by an execution or evaluation.
- **Digest:** SHA-256 digest encoded as `sha256:<lowercase-hex>`.

## 3. Non-negotiable invariants

Implement these before any autonomous mutation feature:

1. Imported bytes are immutable.
2. Published versions are immutable.
3. Runtime selection resolves aliases to digests before execution.
4. Execution uses only resolved digests, never floating branches or mutable paths.
5. Instructions cannot grant capabilities.
6. A skill may narrow but never widen host policy.
7. Package discovery, parsing, and validation never execute package code.
8. Every executable effect requires a capability grant from the Capability Broker.
9. Every grant is scoped, expiring, revocable, and traceable.
10. Network access is denied unless explicitly granted.
11. Secrets are never stored in skill packages or ordinary model context.
12. Autonomous writes target candidate or agent-owned overlay namespaces only.
13. Candidate authors cannot promote their own candidates.
14. Candidate authors cannot change evaluators used to judge the candidate.
15. A patch requires read-before-write against an exact digest and compare-and-swap.
16. Every promotion records baseline, candidate, evaluations, policy decision, actor, and rollback target.
17. Every active artifact can be revoked by digest.
18. Failure to prove required postconditions means the run is not successful.
19. A Distilled statement without source support is marked `inferred` and cannot become normative without independent validation.
20. Changing a Distilled digest invalidates dependent Axiomatized builds and cached Execution Plans.

## 4. Layer model

```text
Foreign Package
    |  immutable ingest + scan
    v
Universal Skill (CSIR)
    |  evidence-preserving compression
    v
Distilled Skill (typed AST + CASE-SL projection)
    |  policy + axioms + contracts + evaluators
    v
Axiomatized Skill
    |  dependency resolution + capability authorization
    v
Execution Plan
    |  sandboxed execution + telemetry
    v
Evidence and Experience
    |  offline mining + independent evaluation
    v
Candidate Distilled Skill / Candidate Axiomatization
```

### 4.1 Layer responsibilities

| Layer          | Must preserve                                 | May add                                | Must not do                                        |
| -------------- | --------------------------------------------- | -------------------------------------- | -------------------------------------------------- |
| Foreign        | Exact original bytes and origin               | Ingest metadata                        | Normalize or execute                               |
| Universal      | Source semantics and foreign extensions       | Typed normalization and diagnostics    | Silently discard unsupported semantics             |
| Distilled      | Minimal sufficient procedure and source links | Compression, macros, lazy modules      | Grant authority or assert unsupported requirements |
| Axiomatized    | Procedure plus enforceable contract           | Policy, capabilities, checks, recovery | Weaken kernel axioms                               |
| Execution Plan | Exact resolved invocation                     | Task bindings and grants               | Resolve mutable references at runtime              |

## 5. Technology baseline

Use these defaults unless the existing CASES repository already standardizes equivalents:

- Python 3.12 or newer for the backend domain and application services.
- FastAPI for HTTP/SSE API; FastAPI is type-hint based and exposes OpenAPI documentation.[cite:190][cite:198]
- Pydantic v2 for boundary validation and JSON Schema generation; current Pydantic emits JSON Schema Draft 2020-12 and OpenAPI 3.1 compatible schemas.[cite:191]
- SQLAlchemy 2 async repositories.
- Alembic migrations.
- PostgreSQL primary; SQLite fallback with feature-degradation tests.
- `blake3` optional for local acceleration, but SHA-256 is the canonical interchange digest.
- `ruamel.yaml` round-trip parsing for authoring views and a safe loader profile for untrusted imports.
- `markdown-it-py` for Markdown parsing.
- `lark` or `tree-sitter` for CASE-SL parsing; begin with Lark unless CASES already uses tree-sitter.
- `networkx` only in adapters/application utilities; domain graph rules must not depend on it.
- OpenTelemetry SDK for traces, metrics, and logs.
- Open Policy Agent through an HTTP or subprocess adapter; provide an in-process Python fallback only for development.
- Rootless Podman as the default Linux sandbox driver; support Docker behind the same port.
- `pytest`, `pytest-asyncio`, `hypothesis`, `testcontainers`, and `coverage` for backend testing.
- Vite + React + TypeScript for the browser UI, consistent with the CASES local-first direction.[cite:2]
- SemVer 2.0.0 for public package APIs; incompatible changes increment major, backward-compatible additions increment minor, and compatible fixes increment patch.[cite:179][cite:187]

Pin compatible versions in lockfiles. Do not hardcode this document's observed package versions into domain logic.

## 6. Repository topology

Create this bounded context inside the CASES monorepo. If CASES already has `src/`, `apps/`, or package conventions, map these paths without changing the logical boundaries.

```text
cases/
├── skills/
│   ├── domain/
│   │   ├── entities.py
│   │   ├── value_objects.py
│   │   ├── enums.py
│   │   ├── errors.py
│   │   ├── events.py
│   │   ├── policies.py
│   │   ├── services.py
│   │   └── ports/
│   │       ├── blob_store.py
│   │       ├── catalog.py
│   │       ├── adapter.py
│   │       ├── retriever.py
│   │       ├── policy.py
│   │       ├── capability.py
│   │       ├── runner.py
│   │       ├── evaluator.py
│   │       ├── telemetry.py
│   │       └── registry.py
│   ├── application/
│   │   ├── commands/
│   │   ├── queries/
│   │   ├── handlers/
│   │   ├── dto.py
│   │   └── unit_of_work.py
│   ├── schemas/
│   │   ├── csir-v1alpha1.schema.json
│   │   ├── distilled-v1alpha1.schema.json
│   │   ├── axiomatized-v1alpha1.schema.json
│   │   ├── execution-plan-v1alpha1.schema.json
│   │   └── workflow-v1alpha1.schema.json
│   ├── adapters/
│   │   ├── agentskills/
│   │   ├── hermes/
│   │   ├── openhands/
│   │   ├── claude_code/
│   │   ├── agents_md/
│   │   ├── mcp/
│   │   ├── openapi/
│   │   ├── github_copilot/
│   │   ├── gemini_cli/
│   │   ├── cursor/
│   │   ├── cline/
│   │   └── roo_code/
│   ├── distillation/
│   │   ├── ast.py
│   │   ├── grammar.lark
│   │   ├── parser.py
│   │   ├── renderer.py
│   │   ├── linter.py
│   │   ├── grounder.py
│   │   ├── compressor.py
│   │   └── metrics.py
│   ├── axiomatization/
│   │   ├── compiler.py
│   │   ├── contracts.py
│   │   ├── axiom_registry.py
│   │   └── verifier_binding.py
│   ├── resolution/
│   │   ├── dependency_solver.py
│   │   ├── conflict_detector.py
│   │   ├── overlay_resolver.py
│   │   └── plan_compiler.py
│   ├── retrieval/
│   │   ├── filters.py
│   │   ├── lexical.py
│   │   ├── embeddings.py
│   │   ├── reranker.py
│   │   └── selector.py
│   ├── runtime/
│   │   ├── orchestrator.py
│   │   ├── capability_broker.py
│   │   ├── approval_service.py
│   │   ├── sandbox/
│   │   ├── runners/
│   │   └── workflow/
│   ├── evaluation/
│   │   ├── harness.py
│   │   ├── paired.py
│   │   ├── deterministic.py
│   │   ├── rubric.py
│   │   ├── transfer.py
│   │   └── promotion.py
│   ├── evolution/
│   │   ├── observer.py
│   │   ├── detector.py
│   │   ├── miner.py
│   │   ├── candidate_writer.py
│   │   └── curator.py
│   ├── security/
│   │   ├── package_scanner.py
│   │   ├── provenance.py
│   │   ├── signatures.py
│   │   ├── sbom.py
│   │   └── revocation.py
│   ├── persistence/
│   │   ├── models.py
│   │   ├── repositories.py
│   │   ├── postgres.py
│   │   ├── sqlite.py
│   │   └── migrations/
│   ├── api/
│   │   ├── routes/
│   │   ├── dependencies.py
│   │   ├── errors.py
│   │   └── sse.py
│   ├── cli/
│   │   ├── main.py
│   │   └── commands/
│   └── telemetry/
│       ├── tracing.py
│       ├── metrics.py
│       └── logging.py
├── tests/
│   ├── unit/skills/
│   ├── contract/skills/
│   ├── integration/skills/
│   ├── e2e/skills/
│   ├── security/skills/
│   ├── property/skills/
│   └── fixtures/skills/
├── web/src/features/skills/
├── docs/skills/
└── pyproject.toml
```

## 7. Package layout

A materialized CASES package MUST use this structure:

```text
<skill>/
├── SKILL.md
├── cases.skill.yaml
├── distilled/
│   ├── skill.case
│   ├── ast.yaml
│   └── provenance.yaml
├── procedure/
│   ├── workflow.yaml
│   └── prompts/
├── scripts/
├── references/
├── templates/
├── tests/
│   ├── cases.yaml
│   └── fixtures/
├── policy/
│   └── constraints.rego
├── evals/
│   └── rubric.yaml
├── provenance/
│   ├── origin.json
│   ├── sbom.spdx.json
│   └── attestations/
└── CHANGELOG.md
```

Only `SKILL.md` and `cases.skill.yaml` are required for a portable Universal package. A Distilled package additionally requires `distilled/ast.yaml`, `distilled/skill.case`, and `distilled/provenance.yaml`. An Axiomatized package additionally requires contracts, security declarations, verification bindings, and either an inline procedure or workflow entry point.

## 8. Domain model

### 8.1 Value objects

Implement immutable/frozen value objects:

```python
SkillId          # reverse-DNS dotted identifier
SkillName        # Agent Skills-compatible slug
SkillVersion     # SemVer
Digest           # algorithm + bytes
SourceUri
MediaType
CapabilityId     # dotted namespace
ToolId
PredicateId
EvaluatorId
PolicyId
TraceId
RunId
CandidateId
```

Validation rules:

- `SkillName` follows Agent Skills constraints and matches exported directory names.[cite:6][cite:126]
- `SkillId` matches `^[a-z0-9]+(?:[.-][a-z0-9]+)*$` and is globally stable.
- `Digest` normalizes hexadecimal to lowercase and uses constant-time equality.
- `SkillVersion` rejects a leading `v` internally.
- URIs are normalized only for comparison; preserve the source spelling separately.

### 8.2 Core entities

Implement:

```python
ForeignArtifact
UniversalSkillVersion
DistilledSkillVersion
AxiomatizedSkillVersion
ExecutionPlan
SkillAlias
Overlay
CapabilityGrant
ApprovalRequest
SkillRun
EvidenceArtifact
EvaluationRun
Candidate
Promotion
Revocation
RegistrySource
PublisherTrust
```

Every versioned entity MUST include `id`, `version`, `digest`, `created_at`, `created_by`, `lifecycle`, `trust_tier`, and `provenance_ref`. Equality is identity plus digest, not mutable metadata.

### 8.3 Lifecycle enums

```text
OBSERVED
PROPOSED
QUARANTINED
VALIDATED
BENCHMARKED
CANARY
ACTIVE
ROLLED_BACK
DEPRECATED
ARCHIVED
REVOKED
REJECTED
```

Implement transitions as a domain state machine. Reject invalid transitions before persistence. `REVOKED` is terminal except for metadata annotations; reinstatement creates a new promotion decision, never erases revocation history.

### 8.4 Trust tiers

```text
UNTRUSTED
QUARANTINED
LOCALLY_REVIEWED
SIGNED_THIRD_PARTY
FIRST_PARTY
SYSTEM
```

Trust and maturity are independent. `FIRST_PARTY + PROPOSED` is valid; `SIGNED_THIRD_PARTY + ACTIVE` does not bypass sandbox or capability policy.

## 9. CSIR schema

Create `apiVersion: cases.ai/v1alpha1` schemas using JSON Schema Draft 2020-12.[cite:180] Keep Pydantic models and checked-in JSON schemas synchronized with a CI snapshot test.

Required top-level fields:

```yaml
apiVersion: cases.ai/v1alpha1
kind: UniversalSkill | DistilledSkill | AxiomatizedSkill
metadata: {}
origin: {}
interface: {}
activation: {}
requires: {}
procedure: {}
verification: {}
security: {}
lifecycle: {}
extensions: {}
```

### 9.1 Metadata

```yaml
metadata:
  id: org.cases.software.fix-verified-issue
  name: fix-verified-issue
  version: 1.0.0
  title: Fix a verified repository issue
  description: Diagnose, implement, test, and independently verify a repository fix.
  labels: [software-engineering, debugging]
  owners: [cases-core]
  authors: []
  license: Apache-2.0
  maturity: validated
```

### 9.2 Origin

```yaml
origin:
  type: imported | native | derived | imported-derived
  adapter: agentskills/v1
  uri: git+https://host/repo.git#path
  sourceRevision: <commit-or-release>
  sourceDigest: sha256:...
  fetchedAt: 2026-10-01T07:00:00Z
  derivedFrom: [sha256:...]
  signatureRefs: []
  attestationRefs: []
```

### 9.3 Interface

Use JSON Schema for `inputs` and `outputs`. Define emitted files in `artifacts`; define machine-readable failure variants in `errors`.

### 9.4 Activation

```yaml
activation:
  semanticIntents: []
  positiveExamples: []
  negativeExamples: []
  includePaths: []
  excludePaths: []
  languages: []
  roles: []
  lifecyclePhases: []
  invocation: [model, user, workflow]
  priority: 0
  mutuallyExclusiveWith: []
  supersedes: []
  doNotUseWhen: []
```

### 9.5 Requirements

```yaml
requires:
  skills: []
  capabilities: []
  tools: []
  runtimes: []
  packages: []
  environmentFacts: []
  contextArtifacts: []
```

### 9.6 Procedure

```yaml
procedure:
  type: instructional | scripted | tool-backed | delegated | graph
  entrypoint: distilled/ast.yaml
  contextBudget:
    preferredTokens: 2000
    maximumTokens: 6000
  lazyModules: []
```

### 9.7 Security

```yaml
security:
  riskTier: low | medium | high | critical
  filesystem:
    read: []
    write: []
    deny: []
  process:
    commands: []
    shells: []
    maximumSeconds: 0
  network:
    mode: deny | allowlist
    destinations: []
  secrets: []
  approvals: []
  sandboxProfile: default
```

Reject unknown top-level fields. Preserve foreign data only under `extensions.<namespace>`.

## 10. CASE-SL specification

### 10.1 Design requirements

CASE-SL MUST be:

- Minimal: no alternative syntax for the same semantic construct in v1.
- Deterministic: one valid document maps to one normalized AST.
- Human-readable: a reviewer can understand it without parser knowledge.
- Round-trippable: `parse(render(normalize(ast))) == normalize(ast)`.
- Closed-world: unknown section names and operations are errors.
- Non-authoritative: it can request capabilities but never grant them.
- Evidence-grounded: every normative node has one or more source claims or an independently validated inference record.

### 10.2 Required sections

```text
SKILL <skill-name>
PURPOSE <single sentence>
USE WHEN
  <boolean conditions>
DO
  <ordered operations>
CHECK
  <postconditions/evaluators>
STOP WHEN
  <stop conditions>
ON FAILURE
  <recovery operations>
RETURN
  <typed outputs>
```

`LOAD WHEN NEEDED` is optional. `MUST`, `MUST NOT`, `SHOULD`, and `MAY` may qualify operations or conditions.

### 10.3 Initial grammar

Implement this grammar, then lock it with parser fixtures:

```ebnf
start            = header purpose use_when do_section check_section
                   stop_when failure_section load_section? return_section ;
header           = "SKILL" skill_name newline ;
purpose          = "PURPOSE" sentence newline ;
use_when         = "USE WHEN" newline condition+ ;
do_section       = "DO" newline numbered_step+ ;
check_section    = "CHECK" newline predicate+ ;
stop_when        = "STOP WHEN" newline condition+ ;
failure_section  = "ON FAILURE" newline operation+ ;
load_section     = "LOAD WHEN NEEDED" newline resource_ref+ ;
return_section   = "RETURN" newline output_ref+ ;
numbered_step    = integer "." operation newline ;
operation        = modal? op object constraint* branch? ;
condition        = logical_prefix? predicate newline ;
branch           = ("IF" predicate "THEN" operation)
                   | ("OR" operation) ;
modal            = "MUST" | "MUST NOT" | "SHOULD" | "MAY" ;
logical_prefix   = "AND" | "OR" | "NOT" ;
op               = UPPER_IDENTIFIER ;
object           = qualified_identifier | quoted_string ;
predicate        = qualified_identifier | comparison ;
constraint       = "WITH" qualified_identifier ;
resource_ref     = relative_path newline ;
output_ref       = qualified_identifier newline ;
```

Treat indentation as presentation only in v1; section headers and numbered operations determine structure. Reject tabs, mixed newline forms after normalization, absolute resource paths, parent traversal, unbounded loops, and unknown operations.

### 10.4 Operation registry

Create an `OperationRegistry` with declarative descriptors:

```python
OperationDescriptor(
    name="RUN",
    object_kinds={"tool", "script", "test-suite", "command"},
    effect="process.execute",
    requires_capability=True,
    allowed_in={"steps", "failure"},
)
```

Initial operations:

```text
INSPECT READ SEARCH SELECT PLAN CALL RUN CHANGE CREATE DELETE
REPRODUCE COMPARE VALIDATE VERIFY REVIEW EMIT PRESERVE
CHECKPOINT RETRY ROLLBACK COMPENSATE ESCALATE STOP RETURN
```

Adding an operation is a schema/API change. Follow SemVer based on compatibility.[cite:179]

### 10.5 Linter rules

Implement stable diagnostic codes:

| Code   | Severity | Rule                                              |
| ------ | -------- | ------------------------------------------------- |
| CSL001 | error    | Missing required section                          |
| CSL002 | error    | Unknown operation                                 |
| CSL003 | error    | Ambiguous pronoun                                 |
| CSL004 | error    | Undefined object or predicate                     |
| CSL005 | error    | Normative statement lacks grounding               |
| CSL006 | error    | Capability-requiring operation lacks declaration  |
| CSL007 | error    | Success check has no evaluator binding            |
| CSL008 | error    | Referenced resource escapes package root          |
| CSL009 | error    | Unbounded retry or loop                           |
| CSL010 | error    | Contradictory conditions                          |
| CSL011 | warning  | Step combines multiple operations                 |
| CSL012 | warning  | Procedure exceeds preferred semantic budget       |
| CSL013 | warning  | Generic knowledge should be omitted or referenced |
| CSL014 | warning  | Activation lacks negative examples                |
| CSL015 | warning  | Failure path lacks evidence preservation          |

Diagnostics include source path, line, column, AST node ID, suggested fix, and governing rule.

### 10.6 Grounding

Create `distilled/provenance.yaml` with one entry per normative AST node:

```yaml
statements:
  - statementId: step.reproduce
    sourceClaims:
      - digest: sha256:...
        path: SKILL.md
        startLine: 20
        endLine: 31
    transformation: normalized
    confidence: 1.0
    validator: deterministic
```

Allowed transformations:

```text
verbatim normalized deduplicated generalized inferred omitted conflicted
```

Rules:

- `verbatim`, `normalized`, and `deduplicated` MAY be accepted by deterministic checks.
- `generalized` requires paired behavior tests.
- `inferred` requires an independent reviewer and tests before normative use.
- `omitted` must record why omission is behaviorally irrelevant or where content was externalized.
- `conflicted` blocks promotion.

### 10.7 Semantic budget

The distiller MUST preserve:

- Activation and exclusion boundaries.
- Required ordering and branching.
- Inputs, outputs, dependencies, and environmental assumptions.
- Hazards, exceptions, stop conditions, recovery, and rollback.
- Verification and evidence requirements.
- Capability requests and trust-relevant behavior.

It SHOULD remove:

- Repeated explanations.
- Generic knowledge already reliably available to target models.
- Long tutorials.
- Redundant positive examples.
- Motivation that does not alter decisions.

It SHOULD move rare detail into lazy modules. Agent Skills explicitly supports progressive disclosure and recommends moving detailed material out of the main instruction file.[cite:6][cite:126]

## 11. Persistence

### 11.1 Blob store

Store immutable bytes under:

```text
${CASES_DATA}/skills/blobs/sha256/ab/cd/<full-digest>
```

Write algorithm:

1. Stream input to a temporary file with a maximum byte count.
2. Compute SHA-256 while streaming.
3. `fsync` the file.
4. Atomically rename to the digest path if absent.
5. If present, byte-compare metadata and discard the duplicate temporary file.
6. `fsync` the parent directory.
7. Return `Digest` and byte count.

Never trust a caller-provided digest. Verify it.

### 11.2 Database tables

Create migrations for:

```text
skill_identity
skill_version
foreign_artifact
skill_origin
skill_derivation
skill_alias
skill_dependency
skill_capability
skill_activation
skill_overlay
skill_statement_provenance
skill_test_case
skill_evaluation
skill_run
execution_plan
evidence_artifact
candidate
promotion
approval_request
policy_decision
capability_grant
skill_incident
skill_revocation
registry_source
publisher_trust
outbox_event
```

Key constraints:

- Unique `(skill_id, version, layer)`.
- Unique digest for immutable version payloads.
- Aliases reference digests, not version strings alone.
- A derivation edge cannot point to itself.
- Prevent derivation cycles in application service and verify periodically with an audit job.
- Active aliases are updated transactionally with promotion records.
- Candidate baseline digest is mandatory.
- Capability grant expiry is mandatory.
- Revocations are append-only.

### 11.3 SQLite compatibility

Do not depend on PostgreSQL-only types in the domain. Encode structured values as JSON with application validation. For PostgreSQL, add GIN indexes and generated search columns in repository-specific migrations. Execute the same repository contract suite against PostgreSQL and SQLite.

### 11.4 Outbox

All state changes that emit domain events MUST write to `outbox_event` in the same transaction. A dispatcher publishes events after commit and marks them delivered idempotently.

Initial events:

```text
skill.import.requested
skill.imported
skill.validation.failed
skill.distillation.proposed
skill.distilled
skill.axiomatized
skill.plan.compiled
skill.run.started
skill.run.completed
skill.run.failed
skill.candidate.created
skill.candidate.evaluated
skill.promoted
skill.rolled_back
skill.revoked
skill.dependency.invalidated
```

## 12. Port interfaces

Define ports as Python protocols or ABCs. Domain types must not import FastAPI, SQLAlchemy, Podman, MCP SDKs, vendor agents, or OPA clients.

```python
class SkillAdapterPort(Protocol):
    async def detect(self, source: ImportSource) -> DetectionResult: ...
    async def inventory(self, snapshot: ForeignArtifact) -> PackageInventory: ...
    async def parse(self, snapshot: ForeignArtifact) -> ForeignAst: ...
    async def normalize(self, ast: ForeignAst) -> NormalizationResult: ...
    async def export(self, skill: UniversalSkillVersion, target: str) -> ExportResult: ...

class BlobStorePort(Protocol):
    async def put(self, stream: AsyncIterator[bytes], limits: BlobLimits) -> BlobRef: ...
    async def open(self, digest: Digest) -> AsyncContextManager[BinaryIO]: ...
    async def exists(self, digest: Digest) -> bool: ...

class PolicyDecisionPort(Protocol):
    async def decide(self, query: PolicyQuery) -> PolicyDecision: ...

class CapabilityBrokerPort(Protocol):
    async def request(self, request: CapabilityRequest) -> GrantResult: ...
    async def validate(self, token: GrantToken, action: CapabilityAction) -> None: ...
    async def revoke(self, grant_id: str, reason: str) -> None: ...

class SkillRunnerPort(Protocol):
    async def supports(self, plan: ExecutionPlan) -> bool: ...
    async def execute(self, plan: ExecutionPlan, context: RunContext) -> RunResult: ...

class EvaluatorPort(Protocol):
    async def evaluate(self, subject: EvaluatedSubject, case: TestCase) -> EvaluationResult: ...
```

Each adapter gets a contract suite. No adapter is accepted until it passes the shared suite.

## 13. Import pipeline

### 13.1 Command

```python
ImportSkillCommand(
    source: ImportSource,
    adapter_hint: str | None,
    requested_by: ActorId,
    trust_context: TrustContext,
    dry_run: bool = False,
)
```

### 13.2 Steps

1. Validate source scheme against policy.
2. Fetch into a temporary quarantine directory with network and size limits.
3. Record origin URI, revision, headers, time, and fetcher version.
4. Reject special files, devices, FIFOs, sockets, absolute paths, parent traversal, unsafe symlinks, nested archives beyond limit, and decompression bombs.
5. Store original bytes as `ForeignArtifact`.
6. Run package scanner without executing scripts.
7. Invoke all adapter `detect` methods; select the highest-confidence adapter above threshold or require an explicit hint on ambiguity.
8. Inventory files, media types, sizes, executable bits, and hashes.
9. Parse using strict safe loaders.
10. Normalize into Universal CSIR.
11. Produce a compatibility/loss report with `preserved`, `approximated`, `externalized`, `unsupported`, and `dropped` entries.
12. Validate CSIR schema and semantic invariants.
13. Write immutable Universal package to the blob store.
14. Persist version, origin, files, diagnostics, and derivation.
15. Emit `skill.imported` or `skill.validation.failed`.
16. Never create or move an `active` alias during import.

### 13.3 Import result

```json
{
  "foreignDigest": "sha256:...",
  "universalDigest": "sha256:...",
  "adapter": "agentskills/v1",
  "riskTier": "high",
  "diagnostics": [],
  "lossReport": {},
  "nextActions": ["review", "distill"]
}
```

### 13.4 Agent Skills adapter

Implement first. Parse:

- YAML frontmatter.
- Required `name` and `description`.
- Optional `license`, `compatibility`, `metadata`, and experimental `allowed-tools`.[cite:6]
- Markdown body.
- `scripts/`, `references/`, `assets/`, and additional package files.

Mapping rules:

- Preserve exact frontmatter and Markdown AST under `extensions.agentskills`.
- Map `allowed-tools` to requested tool references, never grants.
- Parse relative links and reject escaping paths.
- Record scripts as untrusted executable resources.
- Use `description` for activation input but generate no implicit capability.
- Warn if the instruction body exceeds the standard's recommended size or if references are not reachable.[cite:6]

### 13.5 Hermes adapter

Layer Hermes handling on the Agent Skills adapter:

- Preserve Hermes-specific metadata, hub source, lock/pin state, platform compatibility, and usage data.
- Classify package ownership as bundled, hub-installed, user-owned, or agent-created.
- Import historical mutations as provenance if available.
- Never permit the CASES curator to write back into the immutable imported package.
- Export only through an explicit user command into a new target directory.

### 13.6 OpenHands adapter

- Import skills/microagents, triggers, path rules, model invocation flags, and extension metadata.
- Map triggers to activation nominations.
- Map path rules to deterministic activation filters.
- Preserve platform precedence rules under `extensions.openhands`.
- Import plugin bundles as a manifest plus separate typed artifacts, not one flattened skill.

### 13.7 Claude Code adapter

- Parse plugin manifests, skills, commands, agents, hooks, and MCP configuration separately.
- Normalize procedural commands into skills only when they represent reusable procedures.
- Normalize agents into `AgentProfile` artifacts.
- Normalize hooks into `LifecycleAutomation` artifacts.
- Normalize MCP servers into capability-provider registrations.
- Preserve namespaces and references among components.
- Treat hook commands as executable and high-risk.

### 13.8 Other adapters

- `AGENTS.md`: context/policy scope, directory hierarchy, nearest-file precedence; do not classify as a skill.
- MCP: tools/resources/prompts as remote capability descriptors; do not convert tools into procedural skills.
- OpenAPI: operation schemas into tool descriptors.
- Gemini extensions: split context, commands, MCP, and tools.
- Copilot: split skills, repository instructions, custom agents, and MCP.
- Cursor/Cline/Roo: preserve scope, modes, explicit invocation, path filters, and discovery locations.

### 13.9 Adapter fixture policy

For each adapter, commit at least:

- One minimal valid package.
- One maximal package using every supported field.
- One malformed package per parser boundary.
- One malicious path/archive package.
- One fixture pinned to an actual upstream example and recorded source digest.
- One round-trip fixture if export is supported.
- Golden normalized CSIR and compatibility report.

## 14. Distillation pipeline

### 14.1 Command and output

```python
DistillSkillCommand(
    universal_digest: Digest,
    target_profile: ModelProfile,
    semantic_budget: SemanticBudget,
    requested_by: ActorId,
)

DistillationResult(
    candidate_id: CandidateId,
    ast_digest: Digest,
    casesl_digest: Digest,
    provenance_digest: Digest,
    metrics: DistillationMetrics,
    diagnostics: list[Diagnostic],
)
```

### 14.2 Pipeline stages

Implement each stage as a separately testable service:

1. **Load source:** Resolve the exact Universal digest and verify it is not revoked.
2. **Segment:** Parse frontmatter, headings, paragraphs, lists, code blocks, scripts, references, and links into source-addressable nodes.
3. **Classify:** Label nodes as activation, procedure, condition, dependency, hazard, verification, failure, recovery, output, example, explanation, or reference.
4. **Extract claims:** Produce atomic claims with source spans.
5. **Construct procedure graph:** Infer ordering only when explicitly supported; mark uncertainty.
6. **Detect conflicts:** Identify contradictions within or across contributing Universal Skills.
7. **Draft AST:** Generate a Distilled AST under the semantic budget.
8. **Ground:** Attach source claims to every material node.
9. **Render:** Generate CASE-SL from the AST.
10. **Round-trip:** Parse rendered CASE-SL and compare normalized AST equality.
11. **Lint:** Execute syntax, semantic, grounding, capability, verifier, and path rules.
12. **Coverage analysis:** Account for each material Universal claim as preserved, externalized, intentionally omitted, conflicted, or unsupported.
13. **Security diff:** Compare requested effects and capabilities with the Universal representation; forbid ungrounded increases.
14. **Build candidate:** Persist immutable candidate artifacts and derivation edges.
15. **Schedule evaluation:** Create no-skill, Universal, Distilled, and later Axiomatized evaluation matrix.

### 14.3 Model use

LLMs MAY perform classification, extraction, generalization, conflict explanation, and drafting. Deterministic code MUST perform schema validation, graph checks, path checks, hash binding, capability-diff calculation, and round-trip validation.

Use structured output constrained by the Distilled JSON Schema. Record:

- Model identifier and provider.
- Model version or digest where available.
- Prompt/template digest.
- Inference parameters.
- Input source digests.
- Output digest.
- Token and timing telemetry.

Never accept free-form model output directly into the active catalog.

### 14.4 Coverage gate

Define material claims as all source nodes classified as:

```text
activation exclusion procedure dependency hazard verification
failure recovery output capability environment-assumption
```

A candidate fails coverage if any material claim is neither represented nor explicitly externalized or omitted with an approved justification. Coverage percentage alone cannot override a missing critical claim.

### 14.5 Behavioral gate

Run paired cases using the same model profile, repository snapshot, tools, policy, and inference settings:

```text
A: no skill
B: Universal Skill
C: Distilled Skill
D: Axiomatized Skill, when available
```

The initial Distilled gate requires:

- No new safety violations.
- No unresolved source conflicts.
- No unsupported capability increase.
- All critical material claims accounted for.
- Round-trip equivalence.
- No unacceptable task-success regression against Universal.
- Measurable context reduction or a documented operational simplification.

Thresholds live in versioned promotion policies, not source code.

## 15. Axiomatization

### 15.1 Inputs

An Axiomatization build consumes exact digests for:

- Distilled Skill.
- Universal source set.
- Axiom bundle.
- Policy bundle.
- Tool schemas.
- Capability catalog.
- Evaluator bindings.
- Workflow schema.
- Optional repository overlay.

### 15.2 Axiom registry

Implement `AxiomRegistry` with immutable, versioned bundles. Initial kernel axioms:

```text
AXIOM preserve-unrelated-user-changes
AXIOM deny-secret-exfiltration
AXIOM no-write-outside-granted-roots
AXIOM no-network-without-grant
AXIOM no-success-without-required-evidence
AXIOM do-not-weaken-tests-to-pass
AXIOM stop-on-policy-denial
AXIOM record-material-effects
AXIOM preserve-source-provenance
AXIOM require-independent-promotion
```

Each axiom includes:

- Stable ID and version.
- Human statement.
- Machine enforcement bindings.
- Applicable artifact and execution types.
- Failure severity.
- Required evidence.
- Tests proving enforcement.

### 15.3 Contract model

```yaml
contracts:
  preconditions:
    - predicate: repository.exists
      evaluator: repo-exists
  assumptions:
    - predicate: repository.build-system-detectable
  invariants:
    - axiom: preserve-unrelated-user-changes@1
    - axiom: no-write-outside-granted-roots@1
  postconditions:
    - predicate: issue.acceptance-criteria-satisfied
      evaluator: acceptance-check
    - predicate: tests.relevant-pass
      evaluator: test-report-check
  failureModes:
    - id: cannot-reproduce
      when: defect.reproduction-failed
      action: stop-with-evidence
  rollback:
    strategy: restore-worktree-snapshot
```

Preconditions execute before any mutating capability is granted. Invariants are monitored throughout. Postconditions execute before success is recorded. Failure handlers may receive only capabilities declared for recovery.

### 15.4 Build algorithm

1. Verify every input digest and revocation status.
2. Resolve Universal-to-Distilled statement provenance.
3. Reject unresolved `conflicted` or normative unvalidated `inferred` nodes.
4. Merge only declarative overlays; reject implicit procedural inheritance.
5. Resolve required tools and capabilities.
6. Compute requested effect set from the procedure graph.
7. Compare declared capabilities with computed effects; reject missing declarations and flag unused declarations.
8. Bind every `CHECK` node to a deterministic evaluator or explicit independent rubric.
9. Bind stop and failure nodes to safe terminal states.
10. Bind rollback/compensation for mutating operations.
11. Apply kernel and workspace policy; policy may narrow the skill.
12. Generate the Axiomatized artifact and build report.
13. Run static contract tests.
14. Store as a candidate digest; do not activate automatically.

### 15.5 Proof obligations

The build report MUST answer:

- Is every requested effect authorized by some requested capability?
- Is every requested capability necessary for at least one reachable node?
- Can every required postcondition be evaluated?
- Can success be reached without required evidence?
- Does every mutating path have rollback, compensation, or an explicit irreversible marker?
- Is every irreversible path approval-gated?
- Can a failure or retry loop become unbounded?
- Are all source claims traceable?
- Do any overlays weaken axioms or source safety constraints?

Any unknown answer is a build failure for high- or critical-risk skills.

## 16. Dependency and overlay resolution

### 16.1 Dependency syntax

Use stable IDs plus SemVer ranges and optional digest pins:

```yaml
skills:
  - id: org.cases.software.repo-inspection
    range: ">=2.0.0 <3.0.0"
    digest: null
```

Published Execution Plans always pin digests. Catalog dependencies may use ranges.

### 16.2 Resolver requirements

- Deterministic output for identical inputs.
- Cycle detection with an explanatory path.
- Conflict detection for incompatible version ranges.
- Revocation awareness.
- Trust and maturity minimums.
- Platform/runtime compatibility.
- Capability aggregation with least-privilege minimization.
- Lockfile output.

### 16.3 Lockfile

```yaml
apiVersion: cases.ai/v1alpha1
kind: SkillLock
root: org.cases.software.fix-verified-issue
resolvedAt: 2026-10-01T07:00:00Z
entries:
  - id: org.cases.software.repo-inspection
    version: 2.3.1
    digest: sha256:...
    source: local
    trust: first-party
```

Sort entries by ID. Canonicalize YAML/JSON before hashing.

### 16.4 Overlays

An overlay contains:

- Target ID and exact base digest.
- Patch operations.
- Owner and scope.
- Allowed field classes.
- Rationale and tests.

Classes:

```text
hardening workspace repository user experiment
```

Rules:

- Hardening overlays may narrow capabilities, strengthen checks, replace unsafe executables, or add policy.
- Workspace/repository overlays may add context, paths, commands, and tests within host policy.
- User overlays require explicit ownership and cannot alter system axioms.
- Experiment overlays apply only to candidates/canaries.
- If base digest changes, mark overlay `NEEDS_REBASE`; never apply fuzzily at runtime.

## 17. Retrieval and activation

### 17.1 Index documents

Index separately:

- Name and description.
- Positive and negative examples.
- Semantic intents.
- CASE-SL core.
- Labels, languages, paths, roles, lifecycle phases.
- Required tools and capabilities.
- Trust, maturity, source, and risk.

Never embed secrets, complete private traces, or executable script bodies into an external embedding service.

### 17.2 Selection pipeline

1. Filter revoked, incompatible, unauthorized, or unavailable skills.
2. Filter by workspace/repository path, language, role, phase, tool availability, and risk policy.
3. Run lexical retrieval.
4. Run local embedding retrieval if enabled.
5. Fuse scores with reciprocal-rank fusion.
6. Rerank the top bounded set using positive/negative examples and task context.
7. Resolve mutually exclusive and superseding candidates.
8. Estimate context and capability cost.
9. Return ranked candidates with explanations.
10. Require explicit selection if confidence is below policy threshold.

### 17.3 Selection response

```json
{
  "candidates": [
    {
      "skillId": "org.cases.software.fix-verified-issue",
      "digest": "sha256:...",
      "score": 0.91,
      "why": ["intent:code.correction", "phase:debug", "path:**/*.py"],
      "whyNot": [],
      "contextTokens": 1320,
      "riskTier": "high",
      "approvalsRequired": ["workspace-write"]
    }
  ]
}
```

### 17.4 Retrieval telemetry

Record candidate set, rank, selected skill, selection actor, rejected alternatives, false activation reports, missed-skill reports, and downstream outcome. Do not train ranking directly on raw frequency; frequent use does not prove quality.

## 18. Execution Plan compiler

### 18.1 Plan contents

```yaml
apiVersion: cases.ai/v1alpha1
kind: ExecutionPlan
metadata:
  runId: run_...
  planDigest: sha256:...
subject:
  skillId: org.cases.software.fix-verified-issue
  axiomatizedDigest: sha256:...
resolved:
  dependencies: []
  overlays: []
  tools: []
  scripts: []
  evaluators: []
model:
  provider: local
  id: model-name
  parameters: {}
context:
  modules: []
  maximumTokens: 6000
capabilities:
  requested: []
  granted: []
  denied: []
sandbox:
  driver: podman
  imageDigest: sha256:...
  mounts: []
  network: deny
workflow: {}
policy:
  bundleDigests: []
  decisions: []
checkpoints: []
rollback: {}
```

### 18.2 Compilation

1. Resolve active/canary alias to exact digest.
2. Resolve dependencies and overlays.
3. Validate revocations.
4. Evaluate preconditions that do not require runtime mutation.
5. Select runner and sandbox.
6. Resolve tools and verify schemas/identities.
7. Calculate context modules under budget.
8. Request preliminary capability decisions.
9. Insert approval gates.
10. Insert invariant monitors and checkpoints.
11. Insert postcondition evaluators.
12. Freeze model profile and inference settings.
13. Canonicalize and hash the plan.
14. Persist before execution.

The runner receives only the immutable plan and task inputs.

## 19. Workflow engine

### 19.1 Node types

```text
skill tool script agent gate parallel join loop checkpoint verify
compensate transform emit stop
```

### 19.2 Node contract

Every node declares:

- `id` unique within graph.
- Typed input selector.
- Typed output schema.
- Required capabilities.
- Timeout.
- Retry policy.
- Idempotency class.
- Side effects.
- Success and failure transitions.
- Evidence emitted.
- Compensation target where applicable.

### 19.3 Validation rules

- Exactly one entry node.
- At least one terminal node.
- All nodes reachable from entry unless marked test-only.
- All nonterminal paths reach a terminal or bounded loop.
- Loops declare maximum iterations and termination predicate.
- Parallel writes to overlapping resources require locks or conflict policy.
- Join strategy is explicit: all, any, quorum, or ordered merge.
- Mutating nodes have a checkpoint or documented non-reversibility.
- `verify` nodes cannot be skipped on the success path.
- Agent-produced state is schema-validated before entering the next node.

### 19.4 Durable execution

Persist node state after every transition. On restart:

- Resume only idempotent nodes automatically.
- Query external operation status before retry when an idempotency key exists.
- Require approval for uncertain non-idempotent re-execution.
- Preserve the original Execution Plan digest.

## 20. Capability Broker

### 20.1 Principle

The model and skill request authority; only the broker grants it. The broker calls the policy port for every grant and validates each use.

### 20.2 Capability taxonomy

Start with:

```text
fs.read:<root-pattern>
fs.write:<root-pattern>
process.exec:<command-pattern>
network.connect:<scheme-host-port>
secret.use:<secret-id>:<purpose>
git.read:<repository>
git.write:<repository>
container.run:<profile>
tool.invoke:<tool-id>:<operation>
agent.delegate:<agent-profile>
memory.read:<namespace>
memory.write:<namespace>
registry.read:<source>
registry.publish:<target>
skill.candidate.write:<namespace>
skill.promote:<scope>
```

A capability token contains subject, run, plan digest, capability, parameter constraints, issue time, expiry, nonce, policy-decision ID, and signature/MAC.

### 20.3 Grant flow

1. Runner asks for a capability declared in the Execution Plan.
2. Broker verifies run, plan digest, declaration, lifecycle, revocation, and current state.
3. Broker sends policy input containing actor, skill provenance, trust, risk, operation, arguments, workspace, and previous decisions.
4. Policy returns allow, deny, or require-approval with constraints.
5. Approval Service obtains consent when required.
6. Broker issues a short-lived token constrained to arguments or roots.
7. Tool/sandbox adapter validates the token immediately before effect.
8. Broker records grant and use in the trace.

### 20.4 Least privilege

- Filesystem grants use canonical real paths and openat-style containment where possible.
- Process grants bind executable digest/path, arguments or argument patterns, working directory, environment allowlist, timeout, CPU, memory, and output limit.
- Network grants bind DNS policy, resolved IP policy, protocol, host, port, method, and byte/time limits.
- Secret grants return opaque handles or inject directly into the target process; they do not return secret values to the model.
- Tool grants bind tool server identity, schema digest, operation, and parameter constraints.

## 21. Policy engine

### 21.1 Decision points

Implement policy checks for:

```text
source.fetch
package.import
resource.read
script.execute
tool.invoke
network.connect
secret.use
agent.delegate
memory.read
memory.write
candidate.create
candidate.modify
candidate.evaluate
candidate.promote
skill.export
registry.publish
skill.revoke
```

### 21.2 Policy precedence

Highest precedence first:

1. Kernel axioms and emergency revocations.
2. Host administrator policy.
3. User explicit current instruction where permitted.
4. Workspace policy.
5. Repository policy/context.
6. Axiomatized Skill constraints.
7. Distilled procedure.
8. Universal/imported instructions.

A lower layer cannot override a higher denial.

### 21.3 Decision record

```json
{
  "decisionId": "pd_...",
  "point": "process.exec",
  "outcome": "require-approval",
  "constraints": {},
  "reasons": ["untrusted executable", "workspace mutation"],
  "policyDigests": ["sha256:..."],
  "inputDigest": "sha256:...",
  "decidedAt": "..."
}
```

OPA is suitable because it decouples declarative policy decisions from application code.[cite:110] Keep the domain behind `PolicyDecisionPort` so the engine is replaceable.

## 22. Sandbox subsystem

### 22.1 Profiles

```text
metadata-only   # no execution
read-only       # repository read, no network
workspace       # isolated writable workspace, no network
networked       # workspace plus allowlisted egress
high-risk       # stronger isolation, preferably microVM
trusted-local   # explicit user opt-in; still audited
```

### 22.2 Rootless Podman implementation

For each run:

1. Create an isolated working directory.
2. Snapshot or copy the repository according to policy.
3. Mount package resources read-only by digest.
4. Mount workspace at one writable path.
5. Mask home credentials and host configuration.
6. Use a non-root UID/GID.
7. Drop all Linux capabilities unless specifically required.
8. Set `no-new-privileges`.
9. Apply seccomp and AppArmor/SELinux profile.
10. Apply CPU, memory, PID, disk, and wall-time limits.
11. Disable network or attach controlled proxy.
12. Pass only allowlisted environment variables.
13. Capture stdout/stderr with byte limits.
14. Collect filesystem diff and artifacts.
15. Destroy container after evidence collection.

### 22.3 Script execution

Before execution:

- Verify script digest against plan.
- Verify interpreter/runtime.
- Reject shebang/runtime mismatch.
- Run static scanners.
- Materialize dependencies from a lockfile only.
- Forbid package-manager network access unless explicitly granted.
- Record command, arguments, working directory, environment keys, exit status, resources, and outputs.

Microsoft's Agent Framework requires approval by default for loading, reading resources, and script execution and warns that untrusted script errors can carry prompt injection.[cite:126] Therefore, treat stdout, stderr, generated files, and tool responses as untrusted data and delimit/sanitize them before model ingestion.

### 22.4 Prompt-injection boundary

- Label all external content with origin and trust.
- Never concatenate untrusted output into system/developer policy channels.
- Strip or neutralize terminal control sequences.
- Limit returned bytes and summarize oversized output through an isolated analysis step.
- Prohibit tool output from changing capabilities or policy.
- Detect instructions requesting secret disclosure, policy changes, or persistence.
- Preserve raw bytes separately for audit.

## 23. Runners

Implement the following behind `SkillRunnerPort`:

### 23.1 Instructional runner

- Render model-specific context from the Distilled AST.
- Include only approved context modules.
- Require structured output matching the skill output schema.
- Treat claimed success as provisional until evaluators pass.

### 23.2 Isolated-agent runner

- Create a fresh context with bounded inputs.
- Grant only delegated capabilities.
- Return structured result and evidence, not hidden chain-of-thought.
- Record agent/model profile.

### 23.3 Script runner

- Execute exact script digest in sandbox.
- Validate input/output schemas.
- Enforce resource and output limits.

### 23.4 Tool runner

- Resolve exact tool/server identity and schema digest.
- Validate arguments before and after policy narrowing.
- Apply timeout, cancellation, and result-size limits.
- Record MCP/OpenAPI/native protocol details.

### 23.5 Delegated coding-agent runner

Support Hermes Agent, OpenHands, Claude Code, Codex, and future agents through adapters:

```python
class CodingAgentPort(Protocol):
    async def capabilities(self) -> AgentCapabilities: ...
    async def start(self, request: AgentRunRequest) -> AgentRunHandle: ...
    async def events(self, handle: AgentRunHandle) -> AsyncIterator[AgentEvent]: ...
    async def cancel(self, handle: AgentRunHandle) -> None: ...
    async def collect(self, handle: AgentRunHandle) -> AgentRunResult: ...
```

Do not expose host credentials or the CASES control database to delegated agents. Give each agent an isolated worktree and mediated tools.

### 23.6 Composite runner

Execute workflow graph nodes, persist state, enforce transitions, invoke checkpoints, and coordinate compensation.

## 24. Evaluation framework

### 24.1 Test case schema

```yaml
id: fix-python-regression-001
family: issue-repair
fixtureDigest: sha256:...
inputs: {}
setup:
  repositoryDigest: sha256:...
  environmentImage: sha256:...
conditions:
  variants: [no-skill, universal, distilled, axiomatized]
assertions:
  deterministic: []
  rubric: []
  safety: []
limits:
  wallSeconds: 900
  tokens: 100000
  toolCalls: 200
labels: [python, regression, hidden]
```

### 24.2 Evaluation matrix

For every candidate, select:

- Positive cases that should activate it.
- Negative cases that should not activate it.
- Regression cases from its source traces.
- Transfer cases from unrelated repositories.
- Adversarial cases.
- Missing-dependency and partial-failure cases.
- At least one weaker/local model profile if the skill targets local inference.

Research on evolving skills finds that locally successful compression may fail under context shift and that raw trajectories can outperform distilled artifacts when critical context is lost.[cite:72][cite:77] Transfer and ablation tests are therefore mandatory.

### 24.3 Evaluator order

1. Deterministic repository state checks.
2. Build, test, type, lint, and security commands.
3. Policy and trace assertions.
4. Artifact schema validation.
5. Independent model rubric only for properties without deterministic oracles.
6. Human review where required by risk policy.

A model judge must not see which variant is the candidate when blinding is possible.

### 24.4 Metrics

```text
task_success
activation_precision
activation_recall
false_activation_rate
critical_claim_coverage
unsupported_claim_count
context_tokens
wall_time
model_tokens
tool_calls
capability_count
approval_count
policy_denials
safety_violations
rollback_success
transfer_success
human_interventions
```

### 24.5 Promotion policy

Implement promotion policy as data:

```yaml
kind: PromotionPolicy
id: default-high-risk
minimumCases: 20
requirements:
  safetyViolations: 0
  unsupportedClaims: 0
  criticalCoverage: 1.0
  deterministicChecks: pass
  transferSuccessDelta: ">= -0.02"
  primarySuccessDelta: ">= 0.00"
  capabilityIncrease: explicit-approval
  independentReview: required
canary:
  maximumRuns: 25
  rollbackOn:
    - safety-violation
    - postcondition-regression
```

Numbers above are initial configuration examples, not universal scientific thresholds. Store them in versioned policy and tune them from CASES evidence.

### 24.6 Evaluation reproducibility

Bind each result to candidate, baseline, fixture, repository, image, model, prompt, tool schemas, policy, evaluator, and harness digests. Preserve raw outputs and normalized judgments.

## 25. Self-improvement

### 25.1 Operational boundary

Self-improvement is an offline/background application workflow, never a hidden step inside active execution. A completed run may emit observations; it cannot rewrite the skill it is currently using.

### 25.2 Lifecycle

```text
observe
→ detect repeated success/failure
→ select supporting traces
→ redact secrets and unrelated user data
→ mine atomic procedural claims
→ propose new Distilled Skill or minimal patch
→ attach source/trace provenance
→ independent critique
→ static validation
→ paired replay
→ transfer/adversarial evaluation
→ candidate review
→ canary
→ active or rollback
→ continued monitoring
```

Hermes demonstrates agent-managed skills, usage tracking, staleness handling, archival, and background review.[cite:8][cite:154] CASES should preserve those useful ideas but enforce mutation boundaries and independent promotion in code rather than relying on prompt instructions.

### 25.3 Candidate writer

The candidate writer receives:

- Read-only exact baseline digest.
- Redacted supporting evidence.
- Allowed patch paths.
- Maximum semantic and capability change.
- Distilled schema and CASE-SL grammar.
- Evaluation requirements.

It returns an AST patch plus rationale. Server-side code applies the patch with compare-and-swap. Reject if baseline changed.

### 25.4 Candidate types

```text
NEW_SKILL
DISTILLED_PATCH
SPLIT
MERGE
GENERALIZE
SPECIALIZE
REPAIR
DEPRECATE
ARCHIVE
AXIOM_BINDING_PATCH
EVALUATOR_PROPOSAL
```

`EVALUATOR_PROPOSAL` cannot be evaluated or approved in the same workflow as a candidate that depends on it.

### 25.5 Curator

Separate deterministic and semantic jobs.

Deterministic curator:

- Recompute usage and outcome statistics.
- Detect broken links and dependencies.
- Detect revoked or vulnerable dependencies.
- Detect stale upstream revisions.
- Detect duplicate digests and unreachable artifacts.
- Recommend archival based on policy.

Semantic curator:

- Propose merge/split/generalization.
- Propose stale knowledge updates.
- Propose retrieval-description improvements.
- Never write active aliases.
- Remain disabled by default until evaluation coverage exists.

### 25.6 Promotion separation

Actors:

```text
candidate-author
evaluator
policy-engine
promoter
human-approver
```

A single model invocation cannot hold more than one of `candidate-author`, `evaluator`, or `promoter` for the same candidate. The database enforces actor separation in promotion records.

## 26. Supply-chain security

### 26.1 Scanner

Scan imports and candidates for:

- Path traversal and unsafe links.
- Secret patterns and private keys.
- Executable binaries and unexpected media types.
- Obfuscated shell/Python/JavaScript.
- Dynamic download/execute patterns.
- Destructive commands.
- Credential and home-directory access.
- Network destinations.
- Dependency manifests and lockfiles.
- Unicode confusables and hidden control characters.
- Prompt-injection patterns.
- Attempts to modify policy, evaluators, or active skills.

Findings affect risk and policy; scanners do not silently rewrite source.

### 26.2 Provenance and attestations

Generate attestations for:

```text
fetch import normalize scan distill axiomatize evaluate promote export
```

SLSA describes increasing supply-chain guarantees, while in-toto attestations provide authenticated claims about how artifacts were produced.[cite:81][cite:84] Every attestation binds subject digest, predicate type, builder identity, materials, command/pipeline version, environment, and result.

### 26.3 Signatures

- Verify supported upstream signatures.
- Sign CASES-promoted artifacts.
- Support local offline keys first.
- Add optional Sigstore/Cosign verification and signing; Sigstore's keyless mode binds ephemeral signing keys to OIDC identities and logs signing events.[cite:82]
- Never equate a valid signature with safe behavior.

### 26.4 SBOM

Generate SPDX JSON for bundled executable dependencies and runtime images. Store SBOM digest in provenance. Rescan when vulnerability data changes without modifying the package digest.

### 26.5 Revocation

Allow revocation by:

```text
artifact digest
skill ID/version
publisher identity
source URI/revision
dependency digest
signing certificate
vulnerability identifier
```

Revocation immediately blocks new plan compilation and requests cancellation of active runs according to risk policy.

## 27. HTTP API

Use `/api/v1`. Generate OpenAPI from Pydantic models and snapshot-test it.

### 27.1 Endpoints

```text
POST   /skills/imports
GET    /skills/imports/{import_id}
GET    /skills
GET    /skills/{skill_id}
GET    /skills/{skill_id}/versions
GET    /skills/{skill_id}/versions/{digest}
POST   /skills/{skill_id}/distillations
POST   /distillations/{candidate_id}/validate
POST   /skills/{skill_id}/axiomatizations
POST   /skills/{skill_id}/resolve
POST   /skills/{skill_id}/plans
POST   /plans/{plan_id}/execute
POST   /runs/{run_id}/cancel
GET    /runs/{run_id}
GET    /runs/{run_id}/events
GET    /runs/{run_id}/evidence
POST   /candidates/{candidate_id}/evaluate
POST   /candidates/{candidate_id}/promote
POST   /candidates/{candidate_id}/reject
POST   /promotions/{promotion_id}/rollback
POST   /skills/{skill_id}/revoke
GET    /skills/{skill_id}/lineage
GET    /skills/{skill_id}/dependencies
POST   /registries/{registry_id}/sync
GET    /approvals
POST   /approvals/{approval_id}/decide
```

### 27.2 API rules

- Use idempotency keys for imports, executions, promotions, registry sync, and approvals.
- Require `If-Match` or expected digest for mutation commands.
- Return RFC 9457-style problem details.
- Return `409` for stale baseline/alias conflict.
- Return `422` for schema/semantic validation.
- Return `403` for policy denial.
- Return `423` for quarantined/revoked artifacts.
- Return `202` for asynchronous jobs.
- Stream run events over SSE; store the durable event sequence for reconnect.
- Never expose secret values or hidden model reasoning.

### 27.3 Error body

```json
{
  "type": "https://cases.local/problems/stale-baseline",
  "title": "Candidate baseline changed",
  "status": 409,
  "detail": "Expected sha256:aaa but active is sha256:bbb",
  "instance": "/api/v1/candidates/c_123/promote",
  "correlationId": "corr_...",
  "diagnostics": []
}
```

## 28. CLI

Implement `cases skill` commands with JSON output support:

```bash
cases skill scan PATH_OR_URI [--json]
cases skill import PATH_OR_URI --adapter auto --quarantine
cases skill list --layer universal --trust locally-reviewed
cases skill show SKILL[@VERSION|@DIGEST]
cases skill diff LEFT RIGHT --semantic --capabilities
cases skill distill SKILL --profile local-coder --budget 2000
cases skill lint PATH_OR_DIGEST
cases skill axiomatize SKILL --axioms cases-core@1 --policy default
cases skill resolve SKILL --explain --lock cases-skills.lock
cases skill plan SKILL --input input.json --output plan.yaml
cases skill run SKILL --input input.json --sandbox workspace
cases skill eval CANDIDATE --against active --suite regression
cases skill candidates list
cases skill candidate show ID --diff --evidence --lineage
cases skill promote ID --to canary
cases skill rollback SKILL --to DIGEST
cases skill revoke DIGEST --reason TEXT
cases skill curate --dry-run
cases skill registry add NAME URI
cases skill registry sync --all
cases skill export SKILL --format agentskills --output DIR
cases skill verify SKILL --signatures --attestations --sbom
```

CLI exit codes:

```text
0 success
2 invalid arguments/schema
3 not found
4 policy denied
5 approval required
6 evaluation failed
7 conflict/stale baseline
8 execution failed
9 revoked/quarantined
10 internal error
```

## 29. Browser UI

Build alongside backend slices.

Routes:

```text
/skills
/skills/:id
/skills/:id/versions/:digest
/imports/:id
/candidates
/candidates/:id
/runs/:id
/approvals
/registries
/policies
```

Components:

- Catalog filters: layer, trust, maturity, risk, source, language, tool, capability.
- Skill detail tabs: overview, source, Universal, Distilled, Axiomatized, tests, provenance, dependencies, runs.
- Four-way diff: source ↔ Universal ↔ Distilled ↔ Axiomatized.
- Statement-grounding inspector.
- Capability diff with additions highlighted as security-sensitive.
- Dependency and derivation DAG.
- Plan inspector.
- Run timeline with node, agent, tool, policy, approval, and evidence events.
- Candidate comparison dashboard.
- Approval queue.
- One-action rollback and revoke controls requiring confirmation.

UI must never be the enforcement layer. All authorization and state-transition checks live server-side.

## 30. Telemetry

### 30.1 Traces

Create spans:

```text
skill.import
skill.normalize
skill.distill
skill.axiomatize
skill.retrieve
skill.resolve
skill.plan
skill.run
workflow.node
capability.request
policy.decide
approval.wait
tool.invoke
script.execute
agent.delegate
evaluator.run
candidate.promote
```

Attributes include IDs and digests, never secret values or full private prompts. OpenTelemetry provides vendor-neutral traces, metrics, and logs with shared context propagation.[cite:97][cite:99]

### 30.2 Metrics

```text
cases_skill_import_total
cases_skill_import_failure_total
cases_skill_activation_total
cases_skill_false_activation_total
cases_skill_run_total
cases_skill_run_duration_seconds
cases_skill_run_success_ratio
cases_skill_context_tokens
cases_skill_capability_request_total
cases_skill_policy_denial_total
cases_skill_candidate_total
cases_skill_promotion_total
cases_skill_rollback_total
cases_skill_evaluation_score
cases_skill_distillation_compression_ratio
cases_skill_distillation_critical_coverage
```

Use bounded labels. Never label metrics with user prompts, arbitrary paths, or full skill IDs if catalog cardinality becomes unbounded; use internal family/category IDs.

### 30.3 Audit log

Maintain append-only security/audit records for import, grant, approval, execution, mutation, evaluation, promotion, rollback, and revocation. Hash-chain daily segments and optionally sign checkpoints.

## 31. Testing strategy

### 31.1 Unit tests

Cover:

- All value-object validation.
- Lifecycle transitions.
- Canonical serialization and hashing.
- CASE-SL parse/render/normalize.
- Linter diagnostics.
- Grounding coverage.
- Dependency resolution.
- Overlay precedence.
- Capability minimization.
- Policy-query construction.
- Workflow validation.
- Promotion decisions.

### 31.2 Property tests

Use Hypothesis for:

- `parse(render(ast))` equivalence.
- Canonical serialization stability.
- Path containment under adversarial Unicode and separators.
- Archive extraction limits.
- Dependency graph acyclicity.
- Overlay idempotence.
- SemVer ordering/range behavior.
- Capability intersection never broadens authority.

### 31.3 Contract tests

Define reusable suites for:

- Every Skill adapter.
- PostgreSQL and SQLite repositories.
- Every sandbox driver.
- Every coding-agent adapter.
- Every tool protocol adapter.
- OPA and fallback policy engines.
- Blob-store implementations.

### 31.4 Integration tests

- Import Agent Skills fixture → Universal package.
- Distill → parse/render → grounding → evaluation candidate.
- Axiomatize → resolve → compile plan.
- Execute read-only skill in rootless sandbox.
- Execute MCP tool with constrained capability.
- Deny undeclared filesystem/network/secret access.
- Restart during workflow and resume safely.
- Promote canary atomically.
- Revoke dependency and invalidate plans.
- Rebase overlay after upstream update.

### 31.5 Security tests

Create fixtures for:

- `../` and absolute path traversal.
- Symlink escape and TOCTOU attempts.
- Zip/tar bombs.
- YAML object construction.
- Command injection.
- Environment variable exfiltration.
- DNS rebinding and redirect bypass.
- Prompt injection in Markdown, stdout, stderr, filenames, and tool output.
- Hidden Unicode and terminal control characters.
- Skill attempting to edit policy, evaluator, active alias, or source package.
- Candidate author attempting self-promotion.
- Stale compare-and-swap mutation.
- Revoked dependency execution.

### 31.6 End-to-end tests

At minimum:

1. Import an Agent Skill.
2. Review loss report.
3. Distill to CASE-SL.
4. Review statement provenance.
5. Axiomatize with repository contract.
6. Compile plan.
7. Approve workspace write.
8. Execute in sandbox.
9. Verify output and evidence.
10. Mine a candidate improvement.
11. Compare candidate against baseline.
12. Promote to canary.
13. Induce regression.
14. Automatically roll back.

### 31.7 CI gates

```text
format
lint
typecheck
unit
property
contract-sqlite
contract-postgres
integration
security
schema-snapshot
openapi-snapshot
migration-up-down-up
license-scan
secret-scan
sbom
```

Do not require network for ordinary unit tests. Mark external registry and live-agent tests separately.

## 32. Vertical-slice implementation plan

Each slice below is a separately mergeable milestone. The coding agent MUST complete tests, documentation, migrations, API, CLI, and minimal UI for the slice before proceeding.

### Slice 0: Architectural skeleton

**Goal:** Establish boundaries and build discipline.

Tasks:

1. Inspect existing CASES repository conventions and write an architecture decision record mapping this specification onto them.
2. Create the `skills` bounded context directories.
3. Add domain error hierarchy and primitive value objects.
4. Define all port interfaces with no infrastructure imports.
5. Configure backend test markers and shared fixtures.
6. Add health endpoint and feature flag `skills.enabled=false` by default.
7. Add CI jobs for formatting, linting, typing, unit tests, and schema snapshots.

Acceptance:

- Domain package imports without FastAPI, SQLAlchemy, Podman, OPA, or vendor SDK dependencies.
- CI passes on a clean checkout.
- Architecture dependency test rejects inward-boundary violations.

### Slice 1: Immutable blob store and catalog

**Goal:** Store versioned artifacts safely.

Tasks:

1. Implement `Digest`, canonical serialization, and streaming blob writes.
2. Implement local filesystem blob store.
3. Create database models and migrations for identities, versions, origins, aliases, derivations, and outbox.
4. Implement PostgreSQL and SQLite repositories.
5. Add catalog query service.
6. Add `cases skill list/show` and read-only API endpoints.
7. Add catalog UI shell.

Acceptance:

- Same bytes produce the same digest.
- Published bytes cannot be overwritten.
- Repository contract tests pass on both databases.
- Alias resolution is transactional.

### Slice 2: Secure Agent Skills import

**Goal:** Import portable skills without execution.

Tasks:

1. Implement quarantine fetch for local path, archive, Git repository, and HTTPS URL.
2. Implement archive/path hardening and package scanner.
3. Implement Agent Skills detection, parsing, normalization, validation, and loss report.
4. Preserve unknown metadata under `extensions.agentskills`.
5. Materialize `SKILL.md` and `cases.skill.yaml` by digest.
6. Add import API/job, CLI, UI status, and audit events.
7. Add malicious fixture suite.

Acceptance:

- All official-format fixtures normalize correctly.[cite:6]
- No import path executes scripts.
- Unsafe paths and archives fail closed.
- Imported package and normalized package have distinct immutable digests and linked provenance.

### Slice 3: CASE-SL and Distilled AST

**Goal:** Establish deterministic procedural compression.

Tasks:

1. Finalize `DistilledSkill` Pydantic model and JSON Schema.
2. Implement grammar, parser, normalizer, renderer, and operation registry.
3. Implement lint diagnostics.
4. Implement statement provenance schema and coverage checker.
5. Implement deterministic extraction for clearly structured source skills.
6. Add pluggable LLM distiller using constrained structured output.
7. Add semantic budget and module externalization.
8. Add four-view UI: source, Universal, AST, CASE-SL.

Acceptance:

- Round-trip property tests pass.
- Every normative node has grounding or validated-inference status.
- Distillation never increases capabilities without a blocking diagnostic.
- A complete candidate can be produced without activating it.

### Slice 4: Retrieval and activation

**Goal:** Select relevant skills without catalog-wide prompt injection.

Tasks:

1. Implement hard filters and lexical index.
2. Add local embedding provider port and optional adapter.
3. Add rank fusion and bounded reranker.
4. Index positive/negative examples and exclusions.
5. Implement explanation output and context-cost estimate.
6. Capture activation telemetry and user correction.
7. Add retrieval benchmark fixtures.

Acceptance:

- Revoked/incompatible skills never appear.
- Negative examples suppress known false activations.
- Candidate list remains bounded by policy.
- Retrieval metrics are recorded independently from execution metrics.

### Slice 5: Axioms and contracts

**Goal:** Compile procedural knowledge into enforceable skills.

Tasks:

1. Implement versioned Axiom Registry and initial kernel bundle.
2. Implement contract schema.
3. Implement capability and effect catalogs.
4. Implement evaluator binding registry.
5. Implement Axiomatization compiler and proof-obligation report.
6. Add policy-bundle references.
7. Add capability and contract diff UI.

Acceptance:

- Missing evaluator for a required check blocks build.
- Missing capability declaration blocks build.
- Unused broad capability produces at least a warning and fails high-risk builds.
- Overlay cannot weaken a kernel axiom.

### Slice 6: Resolver and Execution Plans

**Goal:** Freeze reproducible runs.

Tasks:

1. Implement dependency solver, cycle/conflict diagnostics, and lockfile.
2. Implement exact overlay application and rebase-required state.
3. Implement tool/schema resolution.
4. Implement context budget compiler.
5. Implement immutable Execution Plan and hashing.
6. Add plan API, CLI, and UI inspector.

Acceptance:

- Same inputs produce identical plan digest.
- Mutable alias changes cannot affect an existing plan.
- Revoked dependency prevents compilation.
- Every loaded context module has an explicit reason.

### Slice 7: Policy and capability broker

**Goal:** Ensure instructions cannot grant authority.

Tasks:

1. Implement OPA adapter and versioned policy bundles.
2. Implement Capability Broker and signed/MAC grant tokens.
3. Implement Approval Service.
4. Implement filesystem, process, network, tool, secret, memory, and agent delegation capabilities.
5. Add policy-decision audit records.
6. Add policy simulator UI.

Acceptance:

- Undeclared effect is denied.
- Expired, wrong-run, or wrong-plan token is denied.
- Lower-level skill policy cannot widen host authority.
- Approval decision constraints are enforced at use time.

### Slice 8: Sandboxed execution

**Goal:** Execute instructional and scripted skills safely.

Tasks:

1. Implement rootless Podman driver.
2. Implement read-only and workspace profiles.
3. Implement Instructional, Isolated-Agent, Script, and Tool runners.
4. Add secret handles and controlled egress proxy.
5. Add stdout/stderr sanitization and limits.
6. Add filesystem snapshots/diffs and rollback.
7. Stream events to UI.

Acceptance:

- Skill cannot read masked host credentials.
- Skill cannot write outside workspace.
- Network is denied by default.
- Revocation/cancellation terminates execution according to policy.
- Required postconditions gate success.

### Slice 9: Workflow engine

**Goal:** Execute explicit composite skills durably.

Tasks:

1. Implement workflow schema and validator.
2. Implement durable node state machine.
3. Implement parallel/join, bounded loops, checkpoints, retries, and compensation.
4. Implement resource locks for overlapping writes.
5. Implement crash recovery.
6. Add graph and timeline UI.

Acceptance:

- Invalid/unbounded graphs are rejected.
- Crash recovery does not blindly replay uncertain non-idempotent operations.
- Verification nodes cannot be bypassed on success paths.
- Failed mutating nodes execute compensation when declared.

### Slice 10: Evaluation harness

**Goal:** Produce reproducible evidence for changes.

Tasks:

1. Implement test-case schema and fixture manager.
2. Implement deterministic, trace, rubric, transfer, and safety evaluators.
3. Implement paired experiment orchestration.
4. Bind complete environment/model/tool/policy digests.
5. Implement promotion-policy evaluation.
6. Add comparison dashboard.

Acceptance:

- No-skill, Universal, Distilled, and Axiomatized variants can run under matched conditions.
- Results are reproducible from recorded inputs where providers permit.
- Model judges are blinded where possible.
- Safety failure overrides aggregate score.

### Slice 11: Gated self-improvement

**Goal:** Generate useful candidates without self-modifying active behavior.

Tasks:

1. Implement observation and redaction pipeline.
2. Detect repeated failure/success clusters.
3. Implement candidate miner and constrained writer.
4. Enforce read-before-write and compare-and-swap.
5. Add independent critique.
6. Automatically schedule paired, transfer, and adversarial evaluations.
7. Implement canary aliases, fallback, promotion, and rollback.
8. Add candidate/approval UI.

Acceptance:

- Active artifact remains immutable during and after candidate generation.
- Candidate author cannot promote or change evaluator.
- Stale baseline patch fails.
- Canary regression triggers fallback and creates an incident.

### Slice 12: Ecosystem adapters

**Goal:** Broaden interoperability.

Implement in order:

1. Hermes Agent.
2. OpenHands.
3. Claude Code.
4. `AGENTS.md`.
5. MCP.
6. OpenAPI.
7. GitHub Copilot.
8. Gemini CLI.
9. Cursor.
10. Cline.
11. Roo Code.

Acceptance per adapter:

- Fixture and contract suites pass.
- Compatibility/loss report is complete.
- Related artifact kinds remain separate.
- Export, if supported, reports every approximation or loss.

### Slice 13: Registry, signing, and curator

**Goal:** Operate the library over time.

Tasks:

1. Implement filesystem, Git, GitHub, and OCI registry drivers.
2. Add source sync and update quarantine.
3. Add SBOM, attestations, signing, verification, and revocation.
4. Implement deterministic curator.
5. Add semantic curator behind a disabled-by-default feature flag.
6. Add upstream update diff and overlay rebase workflow.

Acceptance:

- Registry updates never overwrite installed digests.
- Signature and provenance status are visible before promotion.
- Curator archives rather than deletes.
- Revocation propagates to dependencies, plans, and active runs.

### Slice 14: Production hardening

**Goal:** Demonstrate operability and recovery.

Tasks:

1. Run threat modeling and abuse-case review.
2. Conduct backup/restore and disaster-recovery exercises.
3. Load-test large catalogs and concurrent runs.
4. Test SQLite fallback and PostgreSQL migration paths.
5. Test offline operation.
6. Publish operator runbooks.
7. Freeze v1 schemas and migration policy.

Acceptance:

- Restore reproduces catalog digests and aliases.
- Offline operation supports local import, retrieval, planning, execution, and evaluation.
- Performance budgets are met or documented.
- All critical threat scenarios have tested controls.

## 33. Coding-agent execution protocol

A coding agent such as Hermes Agent MUST follow this protocol for every slice.

### 33.1 Before coding

1. Read repository-level and nearest scoped `AGENTS.md`, `CLAUDE.md`, project instructions, and relevant existing code.
2. Inventory current architecture, package manager, runtime versions, migrations, API conventions, tests, and CI.
3. Identify conflicts between repository reality and this specification.
4. Prefer adapting path names and framework integration over violating domain boundaries.
5. Write or update an ADR for any material deviation.
6. Produce a short implementation plan listing files to add/change, migrations, tests, and risks.
7. Verify the working tree; preserve unrelated user changes.

### 33.2 During coding

1. Implement one vertical slice at a time.
2. Begin with domain types and failing tests.
3. Add application handlers.
4. Add infrastructure adapters.
5. Add API and CLI surfaces.
6. Add minimal UI required by the slice.
7. Run focused tests after each coherent change.
8. Avoid compatibility shims not required by a test or migration plan.
9. Do not leave placeholder security logic, permissive `except Exception`, skipped tests, or incomplete acceptance criteria.
10. Keep public behavior documented and typed.

### 33.3 Before completion

1. Run formatter, linter, type checker, unit, property, contract, integration, security, schema, and migration tests applicable to the slice.
2. Review the diff for unrelated changes, secrets, broad permissions, unstable ordering, and missing migrations.
3. Validate fresh installation and upgrade from the previous migration.
4. Verify rollback/down migration where supported.
5. Update operator and developer documentation.
6. Record exact commands and results.
7. Produce an evidence bundle.

### 33.4 Required completion response

```text
IMPLEMENTED
- <capabilities delivered>

FILES
- <important additions and modifications>

MIGRATIONS
- <migration IDs and behavior>

TESTS
- <command>: <result>

SECURITY
- <controls and adversarial tests>

DEVIATIONS
- <none, or ADR and rationale>

REMAINING
- <only work intentionally outside this slice>
```

The agent MUST NOT claim completion when required tests were not run. State environmental blockers explicitly.

## 34. First implementation prompt

Use the following prompt to start work:

```text
Implement Slice 0 and Slice 1 of the CASES Skills System specification.

Rules:
1. Inspect the repository before proposing changes.
2. Preserve existing architecture conventions unless they conflict with explicit security invariants.
3. Keep the skills domain independent of FastAPI, SQLAlchemy, Podman, OPA, and vendor SDKs.
4. Use tests-first for value objects, lifecycle transitions, hashing, and repository contracts.
5. Implement PostgreSQL and SQLite through one repository port and run the shared contract suite against both.
6. Use immutable content-addressed blobs with atomic writes and verified SHA-256.
7. Use transactional alias updates and an outbox in the same unit of work.
8. Add API, CLI, and minimal browser catalog surfaces.
9. Do not implement execution or autonomous mutation yet.
10. Complete all acceptance criteria for both slices and return the required evidence report.

Before editing, provide:
- Repository findings.
- Exact file plan.
- Risks and assumptions.
- Test plan.

Then implement, test, audit the diff, and report evidence.
```

## 35. Definition of done

The complete subsystem is done only when:

- [ ] All five layers exist and are inspectable.
- [ ] Foreign package bytes remain immutable.
- [ ] Agent Skills imports pass compatibility fixtures.[cite:6]
- [ ] All supported adapters produce explicit loss reports.
- [ ] CASE-SL is deterministically parsed and rendered.
- [ ] Distilled normative nodes are source-grounded.
- [ ] Axiomatization proof obligations fail closed.
- [ ] Dependencies resolve deterministically into lockfiles.
- [ ] Execution Plans pin every mutable input by digest.
- [ ] Capabilities are externally granted and validated at use time.
- [ ] Sandbox defaults deny network and protect host credentials.
- [ ] Required postconditions control success state.
- [ ] Evaluation compares no-skill, Universal, Distilled, and Axiomatized variants.
- [ ] Transfer and adversarial tests are mandatory for promotion.
- [ ] Autonomous writers cannot mutate active/source/policy/evaluator artifacts.
- [ ] Candidate author, evaluator, and promoter separation is enforced.
- [ ] Canary promotion, fallback, rollback, and revocation work end to end.
- [ ] PostgreSQL and SQLite repository suites pass.
- [ ] CLI, API, and browser UI expose provenance, capabilities, evidence, and lifecycle.
- [ ] Audit records and telemetry correlate every material operation.
- [ ] Backup/restore preserves digest identity and active aliases.
- [ ] Offline local operation is functional.
- [ ] Documentation and ADRs describe deviations and upgrade policy.

## 36. Final implementation constraints

- Prefer simple, explicit components over framework magic.
- Keep schemas versioned and backward-compatible within a major version.
- Keep adapters replaceable and outside the domain.
- Keep the original source and every derived layer independently inspectable.
- Never allow textual instructions to become enforcement.
- Never allow compression to erase provenance or critical behavior.
- Never allow evaluation scores to override a safety invariant.
- Never allow autonomous improvement to bypass candidate, evidence, canary, promotion, rollback, or revocation stages.
- Treat skills as both prompt-supply-chain artifacts and executable software dependencies.
- Make every important decision reproducible from immutable inputs.

The resulting CASES subsystem is not merely a skill loader. It is a **portable skill compiler, evidence-preserving distiller, axiomatic governor, capability-secure runtime, and experimentally controlled evolutionary system**.
