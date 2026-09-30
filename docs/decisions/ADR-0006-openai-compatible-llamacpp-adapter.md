# ADR-0006: OpenAI-compatible llama.cpp adapter

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The system must call the existing OpenAI-compatible llama.cpp server at
`127.0.0.1:8090`. The adapter is the only network egress point for model
calls, and it must respect timeouts, retries, and the "no raw reasoning
persistence" invariant.

## Decision

- A single driven port `ModelGateway` (in the slice's `ports/`) is
  implemented by `LlamaCppAdapter` (in `adapters/`). It speaks the
  OpenAI Chat Completions subset: `GET /v1/models`, `POST /v1/chat/completions`
  (non-streaming and SSE streaming).
- The adapter is constructed with an explicit base URL read from the
  persisted ports manifest + config (never hardcoded to a literal in
  domain/application code). The base URL is constrained to loopback by a
  bootstrap validation check.
- **Timeouts:** connect 5 s, first-token 30 s, overall 120 s (configurable
  via config, bounded by a hard ceiling in code).
- **Retries:** idempotent GET /v1/models may retry once on network error.
  POST /v1/chat/completions is NOT retried automatically (non-idempotent);
  the application layer decides whether to re-plan on failure.
- **Reasoning:** llama.cpp responses may include a `reasoning_content`
  field (observed with the current model). The adapter strips
  `reasoning_content` from all returned data. It is neither stored,
  logged, nor forwarded to the GUI. A unit test asserts the adapter
  output never contains `reasoning_content`.
- The model name is resolved at runtime from `GET /v1/models`; the
  adapter does not hardcode a model identifier.

## Consequences

- Model outages degrade to a `MODEL_UNAVAILABLE` domain error; the VSM
  control loop continues to operate (health, journal, GUI all up).
- No secrets or credentials are involved (loopback, no auth on this host);
  the adapter still rejects non-loopback base URLs as a safety check.
