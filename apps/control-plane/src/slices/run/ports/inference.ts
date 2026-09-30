/**
 * Run-slice output ports (hexagonal boundary, ADR-0003/0004).
 *
 * The application layer depends only on these interfaces. Concrete
 * implementations (llama.cpp adapter, lease table) live in adapters/ and
 * are wired in bootstrap. Tests substitute deterministic fakes.
 */

/** A normalized inference stream frame (reasoning stripped, never stored). */
export type InferenceFrame =
  | { readonly kind: "content"; readonly text: string }
  | { readonly kind: "done"; readonly finishReason: "stop" | "length" | "error" }
  | { readonly kind: "usage"; readonly tokens: number };

export interface InferenceRequest {
  readonly model: string;
  readonly userPrompt: string;
  readonly temperature: number;
  readonly maxOutputTokens: number;
  /** Connect timeout, ms (spec: 5s). */
  readonly connectTimeoutMs: number;
  /** Stream idle timeout, ms (spec: 60s, configurable). */
  readonly streamIdleTimeoutMs: number;
}

export interface InferenceResult {
  readonly finishReason: "stop" | "length" | "error";
  readonly fullText: string;
  readonly tokensUsed: number;
}

/**
 * The inference port (S2 execution lane). The adapter streams frames to
 * `onFrame`; cancellation is signalled by the caller through the returned
 * AbortSignal and honoured within the committed grace period.
 */
export interface InferencePort {
  stream(
    request: InferenceRequest,
    onFrame: (frame: InferenceFrame) => void,
    signal: AbortSignal
  ): Promise<InferenceResult>;
  /** True when the inference endpoint is reachable (readiness probe). */
  ping(): Promise<boolean>;
}

/**
 * Adapter failure taxonomy (connect-timeout | stream-idle-timeout |
 * stream-error | model-unavailable). Mapped by the HTTP layer to RFC 9457
 * Problem Details; carried on the domain InferenceError (errors.ts).
 */
export type InferenceErrorCode =
  | "connect-timeout"
  | "stream-idle-timeout"
  | "stream-error"
  | "model-unavailable";

/**
 * The run lease port (S2). Admitted runs hold a lease until a terminal
 * event commits; Slice 1 caps concurrent runs at 2 with a bounded queue.
 */
export interface RunLeasePort {
  /** Attempt to hold a lease; false when at capacity (queue decision follows). */
  acquire(runId: string): Promise<boolean>;
  release(runId: string): Promise<void>;
  /** Number of held leases (0..2). */
  heldCount(): Promise<number>;
}
