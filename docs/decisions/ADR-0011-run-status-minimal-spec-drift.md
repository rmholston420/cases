# ADR-0011: Run status machine — minimal spec drift in Slice 1

**Status:** Accepted (2026-09-30)
**Deciders:** L. Naljor, Charles

## Context

The specification's Initial Domain Model defines a **9-state** `RunStatus`
machine and a first-class durable queue:

```
requested | queued | admitted | running | cancelling
        | cancelled | completed | failed | rejected
```

with a `cases.run.queued.v1` journal event, §Limits ("Active inference runs:
maximum 2 … Additional admitted runs enter a bounded queue … Queue overflow
returns 429"), and required GUI states "Run queued" / "Cancelling" /
"Cancelled".

The committed contracts (`packages/contracts`) — in place before the
divergence was noticed, tested, and part of commit `2b61f3e` — use a
**6-state** machine:

```
requested | admitted | running | completed
        | cancelled | failed
```

Mapping of spec states onto the committed model used so far:

| Spec state    | Committed model                                      |
| ------------- | ---------------------------------------------------- |
| `queued`      | `requested` + in-memory queue position (not durable) |
| `running`     | `running` (renamed from `started` in this ADR)       |
| `cancelling`  | `running` + `cancellationRequested` flag             |
| `rejected`    | `failed` with `terminalReason: "rejected"` (policy)  |
| others        | 1:1                                                  |

Per the spec's conflict rule, the smallest safe adaptation was chosen, and
human authorization was obtained for this scope decision before changing
committed contracts.

## Decision

1. **Rename** the status value `started` → `running` now (contract, domain,
   tests). The *event type* `cases.run.started.v1` is unchanged — it is the
   spec's own event name and already in the committed payload schemas.
2. **Keep the queue in-memory** in `RunOrchestrator` for Slice 1. A queued
   run stays `requested` until a lease frees; promotion (oldest queued run
   acquires the lease, journals `run.admitted`, executes) is tracked via the
   `pending` promise set, awaited by `drain()` for deterministic shutdown and
   tests. Queue overflow returns `QueueFullError` → 429, per §Limits.
3. **Defer** the durable `queued` / `cancelling` statuses and the
   `cases.run.queued.v1` event to a later slice, alongside the required GUI
   states "Run queued" / "Cancelling". Until then, the required GUI states
   are derivable: "queued" = `requested` + queue position (exposed on
   `RunRecord`), "Cancelling" = `running` + `cancellationRequested`.

## Consequences

- No feature loss: queueing, 429 on overflow, cancellation, and rejection
  are all observable in Slice 1; only their *durability granularity* differs
  from the spec until the deferred slice.
- `RunRecord` must expose queue position so the GUI can render "Run queued"
  without a durable state.
- The deferred slice must: add `queued` + `cancelling` to `RUN_STATUSES`,
  add `cases.run.queued.v1` to the event vocabulary + payload schemas,
  journal it on enqueue, and transition `running` → `cancelling` on
  `cancellationRequested` (aggregate + orchestrator + tests + schema
  contract tests).
- `terminalReason: "rejected"` remains the rejection encoding; a future
  `rejected` status would subsume it (migration note for that slice).

## Supersedes / relates to

- Relates to ADR-0004 (event journal) — the deferred `queued` event extends
  the vocabulary under its hash-chain rules.
- Relates to ADR-0003 (hexagonal boundaries) — the in-memory queue lives in
  the application layer (orchestrator), where admission policy is applied.
