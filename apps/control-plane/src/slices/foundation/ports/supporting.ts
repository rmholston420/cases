/**
 * Testable supporting ports (spec §Testable supporting ports).
 *
 * Domain and application code never reads the wall clock or generates IDs
 * directly — tests substitute deterministic implementations.
 */

/** RFC 3339 UTC instant. */
export type Instant = string;

export interface ClockPort {
  now(): Instant;
}

export interface IdGeneratorPort {
  newId(namespace: IdNamespace): string;
}

export type IdNamespace = "run" | "event" | "message" | "finding" | "signal";

export class SystemClock implements ClockPort {
  now(): Instant {
    return new Date().toISOString();
  }
}

export class RandomIdGenerator implements IdGeneratorPort {
  newId(_namespace: IdNamespace): string {
    return crypto.randomUUID();
  }
}

/** Deterministic clock for tests. */
export class FixedClock implements ClockPort {
  private current: number;
  constructor(startMs: number = Date.parse("2026-09-30T00:00:00.000Z")) {
    this.current = startMs;
  }
  now(): Instant {
    return new Date(this.current).toISOString();
  }
  advance(ms: number): void {
    this.current += ms;
  }
  set(ms: number): void {
    this.current = ms;
  }
}

/** Deterministic sequential IDs for tests. */
export class SequentialIdGenerator implements IdGeneratorPort {
  private counters = new Map<IdNamespace, number>();
  newId(namespace: IdNamespace): string {
    const n = (this.counters.get(namespace) ?? 0) + 1;
    this.counters.set(namespace, n);
    // UUIDv7-shaped, sortable, clearly synthetic
    return `019f0000-0000-7000-8000-${namespace.slice(0, 1)}${String(n).padStart(11, "0")}`;
  }
}
