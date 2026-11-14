import { PostgresLeaseStore, postgresPool } from "@loomwork/plugin-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clusteredRule, leaseEvidenceRule } from "../app/orphans";
import { TEST_LOOM_URL, migrateLoomDb } from "./db";

// The clustered orphan rule against the REAL PostgresLeaseStore: the lease row is stamped and judged
// on DATABASE time (`storeNow`), and that is the clock the rule must compare against — not this
// process's. The unit tests use InMemoryLeaseStore with an injected clock; this proves the same
// four branches hold on the production store, including with a deliberately skewed local clock.

const STALE = 15 * 60_000;
const tag = `ol-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const loom = postgresPool({ connectionString: TEST_LOOM_URL, max: 2 });
let leases: PostgresLeaseStore;

beforeAll(async () => {
  await (await migrateLoomDb()).end();
  leases = new PostgresLeaseStore(loom);
});
afterAll(async () => {
  await leases?.close();
});

const cand = (executionId: string, idleMs: number) => ({
  executionId,
  workflowId: "w",
  status: "running",
  updatedAt: Date.now() - idleMs,
  startedAt: 0,
});
const rule = () => leaseEvidenceRule({ leases, fallback: clusteredRule(STALE), quietMs: 30_000 });

describe("leaseEvidenceRule on PostgresLeaseStore", () => {
  it("expired lease → cancel, fresh event notwithstanding", async () => {
    const id = `${tag}-expired`;
    await leases.acquire(id, "dead-node", 50);
    await new Promise((r) => setTimeout(r, 150));
    expect(await rule()(cand(id, 1_000))).toMatch(/heartbeat lease \(owner dead-node\) expired/);
    await leases.release(id, "dead-node");
  });

  it("live lease + idle past the threshold → kept (the veto)", async () => {
    const id = `${tag}-live`;
    await leases.acquire(id, "live-node", 60_000);
    expect(await rule()(cand(id, STALE + 60_000))).toBeUndefined();
    await leases.release(id, "live-node");
  });

  it("a skewed LOCAL clock cannot expire a live lease (judged on DB time)", async () => {
    const id = `${tag}-skew`;
    await leases.acquire(id, "live-node", 60_000);
    const realNow = Date.now;
    Date.now = () => realNow() + 24 * 3_600_000; // this replica's clock a day ahead
    try {
      expect(await rule()(cand(id, 1_000))).toBeUndefined();
    } finally {
      Date.now = realNow;
      await leases.release(id, "live-node");
    }
  });

  it("no lease: stale → cancel, fresh → keep", async () => {
    const id = `${tag}-none`;
    expect(await rule()(cand(id, STALE + 1_000))).toMatch(/no event for/);
    expect(await rule()(cand(id, 1_000))).toBeUndefined();
  });
});
