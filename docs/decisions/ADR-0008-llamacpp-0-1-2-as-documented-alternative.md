# ADR-0008: llama.cpp 0.1.2 as documented alternative

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor (authorized via clarification), Charles

## Context

The specification's baseline table names llama.cpp **0.1.62**. The live
workstation runs llama.cpp **v0.1.2** on `127.0.0.1:8090` (discovery report,
`/props`, verified during bootstrap). The user authorized proceeding with the
installed server rather than blocking on a model-server upgrade (which would
touch a running, GPU-resident inference service used by other systems).

## Decision

The installed v0.1.2 server is the target for Slice 0/1. The OpenAI-compatible
surface CASES exercises — `GET /v1/models`, `POST /v1/chat/completions`
(non-streaming and SSE streaming), and `reasoning_content` in streaming
deltas — is API-compatible at 0.1.2 (verified live: health, models,
streaming chat with ~118 tok/s). The adapter is written strictly against the
OpenAI-compatible subset, not against llama.cpp-internal endpoints, so the
documented version gap does not create coupling to server-version internals.

## Consequences

- No security boundary is changed: loopback-only, existing server, no auth.
- The live smoke-test report records the actual server version (`0.1.2`)
  side by side with the spec baseline, so the discrepancy is visible in the
  deliverables rather than hidden.
- A future ADR may record the upgrade to 0.1.62 (or the then-current
  release) as an operational change, outside CASES scope.
