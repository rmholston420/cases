/**
 * Unit tests for InMemoryRunLeaseTable (S2 lease, spec §Limits).
 */
import { describe, expect, it } from "vitest";
import { InMemoryRunLeaseTable } from "../../src/slices/run/adapters/run-lease-table.js";
import { RUN_LIMITS } from "../../src/slices/run/domain/run.js";

describe("InMemoryRunLeaseTable", () => {
  it("caps leases at the domain limit (2) and reports heldCount", async () => {
    const table = new InMemoryRunLeaseTable();
    expect(table.capacity).toBe(RUN_LIMITS.maxConcurrentRuns);
    expect(await table.acquire("r1")).toBe(true);
    expect(await table.acquire("r2")).toBe(true);
    expect(await table.acquire("r3")).toBe(false);
    expect(await table.heldCount()).toBe(2);

    await table.release("r1");
    expect(await table.heldCount()).toBe(1);
    expect(await table.acquire("r3")).toBe(true);
    expect(await table.heldCount()).toBe(2);
  });

  it("acquire is idempotent per run (double-acquire keeps one lease)", async () => {
    const table = new InMemoryRunLeaseTable();
    expect(await table.acquire("r1")).toBe(true);
    expect(await table.acquire("r1")).toBe(true);
    expect(await table.heldCount()).toBe(1);
  });

  it("release is idempotent (releasing an unheld id is a no-op)", async () => {
    const table = new InMemoryRunLeaseTable();
    await expect(table.release("ghost")).resolves.toBeUndefined();
    expect(await table.heldCount()).toBe(0);
  });

  it("respects a custom capacity", async () => {
    const table = new InMemoryRunLeaseTable(1);
    expect(await table.acquire("r1")).toBe(true);
    expect(await table.acquire("r2")).toBe(false);
  });

  it("rejects capacity < 1 at construction", () => {
    expect(() => new InMemoryRunLeaseTable(0)).toThrow(/>= 1/);
  });
});
