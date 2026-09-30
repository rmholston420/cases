# ADR-0002: VSM authority model

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The specification (§VSM) defines the VSM (Stafford Beer's Viable System
Model) layers as the governance spine of CASES. A common failure mode in
agent systems is to implement "VSM personas" — LLM prompts that _pretend_ to
be governors. The specification explicitly forbids this.

## Decision

VSM layers are implemented as **executable authorities and control loops** in
TypeScript. Concretely:

- **System 0** (operational activity): the slice application services that do
  the actual work (e.g. planning, execution orchestration).
- **System 1** (operational control): the slice's own control state —
  task lifecycle, retries, timeouts — implemented as code.
- **System 2** (coordination): cross-slice coordination and the event
  journal that sequences state changes.
- **System 3** (resource allocation / policy): the constitution package —
  policy-as-code evaluated on every state transition. This is the
  "constitutional layer": invariants that cannot be overridden by prompts,
  config, or operator input without a policy change + human authorization.
- **System 4** (intelligence / planning): planning services that reason
  about the system's future state. LLM output feeds System 4 _as data_,
  never as authority: every LLM proposal must pass System 3 policy checks
  before it can mutate state.
- **System 5** (constitution / identity): the immutable charter — the
  constitutional invariants, scope boundary, and human-authorization
  gates. Stored as data, verified by tests, and loaded at bootstrap.
- **System 6** (environment): the external context — workstation state,
  the llama.cpp model endpoint, user input via the GUI.

**Rule:** no LLM call ever directly mutates journal state or crosses a
policy boundary. The LLM is a System 4 advisory input; authority always
resides in code.

## Consequences

- The "constitutional invariants" named in the spec (no bypassing policy,
  no raw reasoning persistence) are enforced by System 3/5 code + tests,
  not by prompt engineering.
- LLM failures degrade System 4 gracefully; Systems 0–3, 5, 6 keep
  functioning (spec §failure handling).
