/**
 * Run-slice typed domain errors (coding rules: "Domain errors are typed").
 *
 * Adapters translate external failures into these; the HTTP layer maps
 * them to RFC 9457 Problem Details (spec §API errors).
 */

export class RunDomainError extends Error {
  override readonly name: string = "RunDomainError";
  constructor(message: string) {
    super(message);
  }
}

/** Request failed schema validation or exceeded a bounded limit. */
export class RunRequestInvalidError extends RunDomainError {
  override readonly name = "RunRequestInvalidError";
}

/** S5 policy denied the requested capabilities (fail-closed). */
export class PolicyDeniedError extends RunDomainError {
  override readonly name = "PolicyDeniedError";
  constructor(
    readonly capability: string,
    readonly reason: string
  ) {
    super(`policy denied capability ${capability}: ${reason}`);
  }
}

/** S3 admission rejected the run (not policy; e.g. constitution mismatch). */
export class AdmissionDeniedError extends RunDomainError {
  override readonly name = "AdmissionDeniedError";
}

/** Queue full: 429 with Problem Details. */
export class QueueFullError extends RunDomainError {
  override readonly name = "QueueFullError";
  constructor(message: string = "run queue is full") {
    super(message);
  }
}

/** Inference endpoint unreachable or failed mid-stream. */
export class InferenceError extends RunDomainError {
  override readonly name = "InferenceError";
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/** Unknown run id. */
export class RunNotFoundError extends RunDomainError {
  override readonly name = "RunNotFoundError";
  constructor(readonly runId: string) {
    super(`run ${runId} not found`);
  }
}
