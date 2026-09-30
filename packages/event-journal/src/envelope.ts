/**
 * Durable event envelope (CloudEvents-compatible, spec §Durable event envelope).
 *
 * The envelope is the single canonical shape for every recorded domain
 * transition. Payload schemas are committed under packages/contracts;
 * existing event versions are never redefined.
 */

export type EventTypeId =
  | "cases.run.requested.v1"
  | "cases.run.admitted.v1"
  | "cases.run.rejected.v1"
  | "cases.run.started.v1"
  | "cases.inference.connected.v1"
  | "cases.message.started.v1"
  | "cases.message.content-appended.v1"
  | "cases.message.completed.v1"
  | "cases.inference.usage-recorded.v1"
  | "cases.inference.timing-recorded.v1"
  | "cases.run.cancellation-requested.v1"
  | "cases.run.cancelled.v1"
  | "cases.run.completed.v1"
  | "cases.run.failed.v1"
  | "cases.audit.completed.v1"
  | "cases.audit.finding-raised.v1"
  | "cases.algedonic.signal-raised.v1";

export const ALL_EVENT_TYPES: readonly EventTypeId[] = [
  "cases.run.requested.v1",
  "cases.run.admitted.v1",
  "cases.run.rejected.v1",
  "cases.run.started.v1",
  "cases.inference.connected.v1",
  "cases.message.started.v1",
  "cases.message.content-appended.v1",
  "cases.message.completed.v1",
  "cases.inference.usage-recorded.v1",
  "cases.inference.timing-recorded.v1",
  "cases.run.cancellation-requested.v1",
  "cases.run.cancelled.v1",
  "cases.run.completed.v1",
  "cases.run.failed.v1",
  "cases.audit.completed.v1",
  "cases.audit.finding-raised.v1",
  "cases.algedonic.signal-raised.v1",
] as const;

/** Canonical envelope for a durable domain event. */
export interface DomainEvent<T = unknown> {
  readonly specversion: "1.0";
  /** UUIDv7 of the event itself. */
  readonly id: string;
  readonly source: "urn:cases:control-plane";
  readonly type: EventTypeId;
  /** Aggregate subject (run id). */
  readonly subject: string;
  /** RFC 3339 UTC. */
  readonly time: string;
  readonly datacontenttype: "application/json";
  /** $id of the committed JSON Schema for `data`. */
  readonly dataschema: string;
  readonly runId: string;
  /** Per-run sequence, begins at 1, contiguous. Assigned by the journal. */
  readonly sequence: number;
  readonly correlationId: string;
  readonly causationId?: string;
  /** W3C traceparent, when tracing is active. */
  readonly traceparent?: string;
  readonly policyVersion: string;
  readonly data: T;
}

/** Envelope minus journal-assigned fields; supplied by producers. */
export interface DomainEventInput<T = unknown>
  extends Omit<DomainEvent<T>, "specversion" | "source" | "datacontenttype" | "sequence"> {}
