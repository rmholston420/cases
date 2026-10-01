/**
 * Run aggregate and state machine (Slice 1, spec §Slice 1 → Limits,
 * §Cancellation, §Backend sequence).
 *
 * State machine (terminal states are absorbing):
 *
 *   requested → admitted → running → completed
 *                        ↘ cancelling → cancelled
 *   requested → failed          running → failed
 *
 * Cancellation: cancellation-requested is recorded before the abort is
 * signalled; the run may only be marked cancelled after the committed
 * terminal event. Terminal reasons are the ONLY way a run ends
 * (completed | cancelled | failed).
 *
 * The aggregate is pure: it emits the events that MUST be journaled
 * (returned to the caller) and holds no clock, ID source, or I/O.
 */
import type { DomainEventInput } from "@cases/event-journal";
import {
  RUN_STATUSES,
  TERMINAL_REASONS,
  type RunStatus,
  type TerminalReason
} from "@cases/contracts";
import { RunDomainError } from "./errors.js";

/** Bounded generation controls (spec §Slice 1 → RunBudget). */
export interface RunBudget {
  readonly maxWallTimeMs: number;
  readonly maxInputTokens: number;
  /** Hard output maximum: 8192 tokens. Default: 4096. */
  readonly maxOutputTokens: number;
  /** Automatic retries after model failure: zero in Slice 1. */
  readonly maxRetries: 0;
}

export const DEFAULT_BUDGET: RunBudget = {
  maxWallTimeMs: 10 * 60 * 1000,
  maxInputTokens: 32768,
  maxOutputTokens: 4096,
  maxRetries: 0
};

export const HARD_OUTPUT_MAXIMUM = 8192;

export const RUN_LIMITS = {
  requestBodyBytes: 256 * 1024,
  userMessageBytes: 128 * 1024,
  maxConcurrentRuns: 2,
  defaultQueueLength: 8,
  cancellationGraceMs: 5000,
  discoveryIntervalMs: 60 * 1000,
  llmConnectTimeoutMs: 5000,
  streamIdleTimeoutMs: 60 * 1000,
  replayHeartbeatMs: 15 * 1000
} as const;

/** Browser-disconnect mandate (spec §Cancellation). Slice 1 default: cancel. */
export type DisconnectPolicy = "continue" | "cancel";
export const SLICE1_DISCONNECT_POLICY: DisconnectPolicy = "cancel";

/** Immutable run facts; status and cancellation flag are the mutable state. */
export interface Run {
  readonly id: string;
  readonly threadId: string | null;
  readonly userPrompt: string;
  readonly model: string;
  readonly temperature: number;
  readonly budget: RunBudget;
  readonly policyVersion: string;
  /** Governing constitution version (DoD: recorded on every run). */
  readonly constitutionVersion: string;
  /** SHA-256 digest of the governing constitution bytes. */
  readonly constitutionDigest: `sha256:${string}`;
  readonly requestedAt: string;
  /** Current status. Terminal statuses are absorbing. */
  status: RunStatus;
  /** True once cancellation-requested has been journaled. */
  cancellationRequested: boolean;
  /** null until the run reaches a terminal status (absorbing). */
  terminalReason: TerminalReason | null;
  /** Sequence of the last journaled event for this run. */
  lastSequence: number;
}

/**
 * An event the aggregate demands be journaled. The draft carries no id or
 * time: the application layer materializes those through the supporting
 * ports (deterministic clock/ID source in tests) before journaling.
 * `data` conforms to the committed payload schema for `type`.
 */
export interface RunEventDraft {
  readonly type: DomainEventInput["type"];
  readonly subject: string;
  readonly dataschema: string;
  readonly correlationId: string;
  readonly causationId?: string;
  readonly policyVersion: string;
  readonly data: unknown;
}

export interface RunTransition {
  readonly status: RunStatus;
  /** null when the transition journals no event (e.g. no-op re-entry). */
  readonly event: RunEventDraft | null;
}

function event(
  run: Run,
  type: DomainEventInput["type"],
  data: unknown,
  causationId?: string
): RunEventDraft {
  return {
    type,
    subject: run.id,
    dataschema: `https://cases.dev/schemas/event-payloads.schema.json#${dataShape(type)}`,
    correlationId: run.id,
    ...(causationId !== undefined ? { causationId } : {}),
    policyVersion: run.policyVersion,
    data
  };
}

function dataShape(type: DomainEventInput["type"]): string {
  const shapes: Record<string, string> = {
    "cases.run.requested.v1": "runRequested",
    "cases.run.admitted.v1": "runAdmitted",
    "cases.run.started.v1": "runStarted",
    "cases.run.cancellation-requested.v1": "cancellationRequested",
    "cases.run.cancelled.v1": "runCancelled",
    "cases.run.completed.v1": "runCompleted",
    "cases.run.failed.v1": "runFailed"
  };
  const shape = shapes[type];
  if (shape === undefined) {
    throw new RunDomainError(`no run payload shape for event type ${type}`);
  }
  return shape;
}

/** Validate a run request (spec §Slice 1 → Limits). */
export function validateRunRequest(
  userPrompt: string,
  model: string,
  maxOutputTokens: number,
  temperature: number
): RunBudget {
  if (userPrompt.length === 0 || userPrompt.length > RUN_LIMITS.userMessageBytes) {
    throw new RunDomainError(
      `user prompt must be 1..${RUN_LIMITS.userMessageBytes} bytes, got ${userPrompt.length}`
    );
  }
  if (model.length === 0) {
    throw new RunDomainError("model is required");
  }
  if (
    !Number.isInteger(maxOutputTokens) ||
    maxOutputTokens < 1 ||
    maxOutputTokens > HARD_OUTPUT_MAXIMUM
  ) {
    throw new RunDomainError(
      `maxOutputTokens must be an integer in 1..${HARD_OUTPUT_MAXIMUM}, got ${maxOutputTokens}`
    );
  }
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new RunDomainError(`temperature must be in 0..2, got ${temperature}`);
  }
  return { ...DEFAULT_BUDGET, maxOutputTokens };
}

export function createRun(args: {
  id: string;
  threadId: string | null;
  userPrompt: string;
  model: string;
  temperature: number;
  maxOutputTokens: number;
  policyVersion: string;
  constitutionVersion: string;
  constitutionDigest: `sha256:${string}`;
  requestedAt: string;
}): Run {
  const budget = validateRunRequest(
    args.userPrompt,
    args.model,
    args.maxOutputTokens,
    args.temperature
  );
  const run: Run = {
    id: args.id,
    threadId: args.threadId,
    userPrompt: args.userPrompt,
    model: args.model,
    temperature: args.temperature,
    budget,
    policyVersion: args.policyVersion,
    constitutionVersion: args.constitutionVersion,
    constitutionDigest: args.constitutionDigest,
    requestedAt: args.requestedAt,
    status: "requested",
    cancellationRequested: false,
    terminalReason: null,
    lastSequence: 0
  };
  return run;
}

/** The run.requested event (first durable event of the run). */
export function requestedEvent(run: Run): RunTransition {
  requireStatus(run, ["requested"], "record requested");
  return {
    status: run.status,
    event: {
      type: "cases.run.requested.v1",
      subject: run.id,
      dataschema: "https://cases.dev/schemas/event-payloads.schema.json#runRequested",
      correlationId: run.id,
      policyVersion: run.policyVersion,
      data: {
        mandate: {
          userPrompt: run.userPrompt,
          model: run.model,
          budget: run.budget,
          policyVersion: run.policyVersion,
          requestedCapabilities: ["model.chat"],
          temperature: run.temperature,
          // DoD: "Every run records constitution version and digest."
          constitutionVersion: run.constitutionVersion,
          constitutionDigest: run.constitutionDigest
        }
      }
    }
  };
}

function requireStatus(run: Run, expected: readonly RunStatus[], action: string): void {
  if (!expected.includes(run.status)) {
    throw new RunDomainError(
      `cannot ${action} in status ${run.status} (expected ${expected.join(" | ")})`
    );
  }
}

/** requested → admitted (S3 admission granted, S2 lease held). */
export function admitRun(run: Run): RunTransition {
  requireStatus(run, ["requested"], "admit");
  run.status = "admitted";
  return {
    status: run.status,
    event: event(run, "cases.run.admitted.v1", {
      admissionDecision: { status: "admitted" as const, budget: run.budget }
    })
  };
}

/** admitted → running (first inference frame in flight). */
export function startRun(run: Run, leaseId: string, model: string): RunTransition {
  requireStatus(run, ["admitted"], "start");
  run.status = "running";
  return {
    status: run.status,
    event: event(run, "cases.run.started.v1", { leaseId, model })
  };
}

/**
 * running (or admitted) → cancelling-requested. Idempotent: repeating
 * cancellation while already requested is a no-op with event=null.
 */
export function requestCancellation(run: Run): RunTransition {
  if (run.cancellationRequested) {
    return { status: run.status, event: null };
  }
  requireStatus(run, ["admitted", "running"], "cancel");
  run.cancellationRequested = true;
  return {
    status: run.status,
    event: event(run, "cases.run.cancellation-requested.v1", {
      reason: "human-requested" as const
    })
  };
}

/** running/cancelling → cancelled (after committed terminal event). */
export function markCancelled(run: Run): RunTransition {
  requireStatus(run, ["running"], "mark cancelled");
  if (!run.cancellationRequested) {
    throw new RunDomainError("cannot mark cancelled before cancellation-requested");
  }
  run.status = "cancelled";
  run.terminalReason = "cancelled";
  return {
    status: run.status,
    event: event(run, "cases.run.cancelled.v1", {
      terminalReason: "cancelled" as const
    })
  };
}

/** running → completed. */
export function markCompleted(run: Run): RunTransition {
  requireStatus(run, ["running"], "mark completed");
  run.status = "completed";
  run.terminalReason = "completed";
  return {
    status: run.status,
    event: event(run, "cases.run.completed.v1", {
      terminalReason: "completed" as const
    })
  };
}

/** Any non-terminal → failed. */
export function markFailed(run: Run, errorCode: string, safeSummary?: string): RunTransition {
  requireStatus(run, ["requested", "admitted", "running"], "mark failed");
  run.status = "failed";
  run.terminalReason = "failed";
  const data: Record<string, unknown> = { terminalReason: "failed" as const, errorCode };
  if (safeSummary !== undefined) data["safeSummary"] = safeSummary;
  return {
    status: run.status,
    event: event(run, "cases.run.failed.v1", data)
  };
}

export function isTerminal(run: Run): boolean {
  return run.status === "completed" || run.status === "cancelled" || run.status === "failed";
}

export { RUN_STATUSES, TERMINAL_REASONS };
