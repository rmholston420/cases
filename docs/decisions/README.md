# ADR Index

| ADR                                                                  | Title                                                                                            | Status   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------- |
| [ADR-0001](./ADR-0001-modular-monolith.md)                           | Modular monolith                                                                                 | Accepted |
| [ADR-0002](./ADR-0002-vsm-authority-model.md)                        | VSM authority model                                                                              | Accepted |
| [ADR-0003](./ADR-0003-hexagonal-slice-boundaries.md)                 | Hexagonal slice boundaries                                                                       | Accepted |
| [ADR-0004](./ADR-0004-event-journal-and-sqlite.md)                   | Event journal and SQLite                                                                         | Accepted |
| [ADR-0005](./ADR-0005-agui-sse-browser-transport.md)                 | AG-UI SSE browser transport                                                                      | Accepted |
| [ADR-0006](./ADR-0006-openai-compatible-llamacpp-adapter.md)         | OpenAI-compatible llama.cpp adapter                                                              | Accepted |
| [ADR-0007](./ADR-0007-typescript-5-x-pin.md)                         | TypeScript 5.x pin                                                                               | Accepted |
| [ADR-0008](./ADR-0008-llamacpp-0-1-2-as-documented-alternative.md)   | llama.cpp 0.1.2 as documented alternative                                                        | Accepted |
| [ADR-0009](./ADR-0009-ports-manifest-permissions.md)                 | Port manifest and runtime file permissions                                                       | Accepted |
| [ADR-0010](./ADR-0010-pnpm-12-minimum-release-age-exclusions.md)     | pnpm 12 minimumReleaseAge exclusions                                                             | Accepted |
| [ADR-0011](./ADR-0011-run-status-minimal-spec-drift.md)              | Run status machine — minimal spec drift                                                          | Accepted |
| [ADR-0012](./ADR-0012-run-started-carries-user-prompt.md)            | RUN_STARTED frame carries the user prompt                                                        | Accepted |
| [ADR-0013](./ADR-0013-message-result-custom-frame.md)                | cases.message.result CUSTOM frame                                                                | Accepted |
| [ADR-0014](./ADR-0014-audit-finding-to-algedonic-trigger-mapping.md) | Audit finding → algedonic trigger mapping                                                        | Accepted |
| [ADR-0015](./ADR-0015-sqlite-event-hash-excludes-previous-hash.md)   | SQLite event hash excludes previousHash                                                          | Accepted |
| [ADR-0016](./ADR-0016-orphan-run-recovery-on-journal-open.md)        | Orphan-run recovery on journal open                                                              | Accepted |
| [ADR-0017](./ADR-0017-journal-backup-recovery-projection-rebuild.md) | Journal backup, integrity recovery, projection rebuild                                           | Accepted |
| [ADR-0018](./ADR-0018-otel-observability-adapter.md)                 | Concrete OpenTelemetry adapter behind the observability port                                     | Accepted |
| [ADR-0019](./ADR-0019-telemetry-port-spans-metrics.md)               | OTel-agnostic telemetry port (spans + metrics) for G4c1                                          | Accepted |
| [ADR-0020](./ADR-0020-run-orchestrator-telemetry.md)                 | Run-orchestrator telemetry instrumentation (G4c2)                                                | Accepted |
| [ADR-0021](./ADR-0021-inference-telemetry.md)                        | Inference-lane telemetry instrumentation (G4c3a)                                                 | Accepted |
| [ADR-0022](./ADR-0022-journal-telemetry.md)                          | Journal-lane telemetry instrumentation (G4c3b)                                                   | Accepted |
| [ADR-0023](./ADR-0023-http-telemetry.md)                             | HTTP-lane telemetry instrumentation (G4c3c)                                                      | Accepted |
| [ADR-0024](./ADR-0024-sse-telemetry.md)                              | SSE-lane telemetry instrumentation (G4c3d)                                                       | Accepted |
| [ADR-0025](./ADR-0025-audit-telemetry.md)                            | Audit-lane telemetry instrumentation (G4c3e)                                                     | Accepted |
| [ADR-0026](./ADR-0026-metrics-endpoint.md)                           | `GET /metrics` Prometheus exposition endpoint (G4c3f)                                            | Accepted |
| [ADR-0027](./ADR-0027-missing-operator-scripts.md)                   | The four missing operator scripts — dev, migrate, contracts, live smoke (G5)                     | Accepted |
| [ADR-0028](./ADR-0028-browser-e2e.md)                                | Browser E2E — the missing Playwright config + Slice 1 browser workflow (G6)                      | Accepted |
| [ADR-0029](./ADR-0029-source-monolith-build-run.md)                  | Source-monolith build/run model — root `build` + `start` (G7 build leg, G9 clean-checkout build) | Accepted |
| [ADR-0030](./ADR-0030-run-constitution-digest-read-model.md)         | Surface the governing constitution version + digest on the run read model (G9 Governance 1)      | Accepted |
