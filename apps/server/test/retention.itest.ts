import { flow$ } from "@loomwork/core";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { postgresPool, postgresStorage } from "@loomwork/plugin-postgres";
import {
  type FlowRunner,
  LogLifecycle,
  type RegisteredFlow,
  WorkflowRuntime,
} from "@loomwork/workflow-runtime";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ApprovalGateFlow } from "../app/flows/approval-gate/flow";
import { GATE_SIGNAL } from "../app/human/effects";
import {
  APPROVAL_EXECUTION_PREFIX,
  approvalEvidencePin,
  genuiRetentionPolicy,
  nextCursor,
  runRetentionPass,
  scanCandidates,
} from "../app/retention";
import {
  postgresAdvisoryPassLock,
  postgresApprovalOwnsExecution,
  postgresRetentionCursor,
  postgresRetentionScan,
} from "../app/store/retentionStore";
import { TEST_LOOM_URL, migrateLoomDb } from "./db";

// Retention against the REAL loom schema: the idle-candidate query that reads loom's `events` table
// directly, the app.approvals pin, and the advisory lock. A terminal run past the TTL is removed; the
// approval evidence (named by an app.approvals row, or by its id shape) and a parked run survive.
//
//   cd apps/server && npx vitest run --config vitest.integration.config.ts test/retention.itest.ts

const HOUR = 3_600_000;
const TTL = 30 * 24 * HOUR;
const policy = genuiRetentionPolicy({ ttlMs: TTL });
/** A clock far enough ahead that every run this file starts is past the TTL. */
const FUTURE = Date.now() + 2 * TTL;

const done: FlowRunner<unknown, { ok: true }> = async () => ({ ok: true });
const DoneFlow: RegisteredFlow = {
  definition: flow$({
    id: "ret-itest-done",
    name: "completes",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [],
  }),
  runner: done as FlowRunner<unknown, unknown>,
};
const park: FlowRunner<unknown, unknown> = async (ctx) =>
  ctx.suspend({ on: GATE_SIGNAL, correlationKey: "g" });
const ParkFlow: RegisteredFlow = {
  definition: flow$({
    id: "ret-itest-park",
    name: "parks",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.unknown(),
    steps: [],
  }),
  runner: park,
};

const tag = `ret${process.pid}${Math.random().toString(36).slice(2, 7)}`;
const id = (name: string): string => `${tag}-${name}`;
// Approval gates are named by the production prefix, tagged so the cleanup finds them.
const gateId = `${APPROVAL_EXECUTION_PREFIX}${tag}`;
const namedGateId = id("named-gate"); // no approval- prefix: only the app.approvals row names it
const lineageId = id("lineage");
// The schema admits only content addresses in a version column (newHashChecks.ts).
const HASH = `sha256:${"0".repeat(64)}`;

let app: Pool;
const loom = postgresPool({ connectionString: TEST_LOOM_URL, max: 4 });
const storage = postgresStorage({ url: loom });
const runtime = new WorkflowRuntime({
  eventStore: storage.eventStore,
  snapshotStore: storage.snapshotStore,
  effectRuntime: new EffectRuntime(),
  onWarn: () => {},
});
for (const f of [DoneFlow, ParkFlow, ApprovalGateFlow])
  runtime.registerFlow(f.definition, f.runner);

const start = (f: RegisteredFlow, executionId: string, input: unknown = {}) =>
  runtime.start(f as Parameters<WorkflowRuntime["start"]>[0], input, { executionId });

async function approvedGate(executionId: string): Promise<void> {
  const gate = await start(ApprovalGateFlow, executionId, {
    blueprintId: lineageId,
    versionHash: HASH,
    reportHash: "r",
    requiredQuorum: 1,
    approvers: ["ana"],
  });
  await gate.waitForSuspend();
  const r = await runtime.resume(executionId, {
    eventType: GATE_SIGNAL,
    payload: { status: "approved", votes: [{ approver: "ana", decision: "approve" }] },
  });
  await r.waitForCompletion();
}

const cleanup: string[] = [];
const exists = async (executionId: string): Promise<boolean> =>
  (await storage.eventStore.read(executionId)).length > 0;

async function* mine(source: AsyncIterable<string>): AsyncIterable<string> {
  for await (const x of source) if (x.includes(tag)) yield x;
}

beforeAll(async () => {
  app = await migrateLoomDb();
  await app.query(
    `INSERT INTO app.blueprint_lineages (id, title, owner_id, genesis_version, head_version)
     VALUES ($1, 't', 'u', $2, $2)`,
    [lineageId, HASH]
  );
  await app.query(
    `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, execution_id, created_by)
     VALUES ($1, $3, $4, 'r', $2, 'u')`,
    [id("appr"), namedGateId, lineageId, HASH]
  );
});

afterAll(async () => {
  for (const e of [id("old"), id("parked"), id("fresh"), gateId, namedGateId, ...cleanup]) {
    await storage.eventStore.deleteExecution?.(e);
    await storage.snapshotStore.deleteExecution?.(e);
  }
  await app.query("DELETE FROM app.blueprint_lineages WHERE id = $1", [lineageId]); // cascades approvals
  await app.end();
  await storage.eventStore.close();
  await loom.end();
});

describe("retention over the real Postgres log", () => {
  it("removes a terminal run past the TTL; keeps approval evidence, a parked run and a fresh one", async () => {
    await (await start(DoneFlow, id("old"))).waitForCompletion();
    await (await start(ParkFlow, id("parked"))).waitForSuspend();
    await approvedGate(gateId);
    await approvedGate(namedGateId);

    const pin = approvalEvidencePin(postgresApprovalOwnsExecution(app));
    // The lifecycle as config.ts builds it: the same pin, on app.lifecycle.
    const lifecycle = new LogLifecycle(storage.eventStore, storage.snapshotStore, {
      pinned: pin,
      ...(storage.branchRegistry !== undefined && { branchRegistry: storage.branchRegistry }),
    });
    const scan = postgresRetentionScan(loom);
    const candidates = (cutoff: number): AsyncIterable<string> =>
      scanCandidates({ scan, cutoffMs: cutoff }).ids;

    // The candidate query itself: everything idle past the cutoff, nothing newer.
    const idle = [];
    for await (const x of mine(candidates(FUTURE - TTL))) idle.push(x);
    expect(idle).toEqual(expect.arrayContaining([id("old"), id("parked"), gateId, namedGateId]));
    const none = [];
    for await (const x of mine(candidates(Date.now() - TTL))) none.push(x);
    expect(none).toEqual([]); // nothing this file started is 30 days idle yet

    const dry = await runRetentionPass({
      lifecycle,
      candidates: mine(candidates(FUTURE - TTL)),
      policy,
      pin,
      now: FUTURE,
    });
    expect(dry).toMatchObject({ apply: false, reclaimed: 1, pinned: 2, notTerminal: 1, failed: 0 });
    expect(await exists(id("old"))).toBe(true); // a dry run deletes nothing

    const real = await runRetentionPass({
      lifecycle,
      candidates: mine(candidates(FUTURE - TTL)),
      policy,
      pin,
      apply: true,
      now: FUTURE,
    });
    expect(real).toMatchObject({ reclaimed: 1, pinned: 2, notTerminal: 1, failed: 0 });

    expect(await exists(id("old"))).toBe(false);
    expect(await exists(id("parked"))).toBe(true);
    for (const g of [gateId, namedGateId]) {
      const log = await storage.eventStore.read(g);
      expect(
        log.some((e) => e.eventType === "APPROVAL_GRANTED" || e.eventType === "EXECUTION_COMPLETED")
      ).toBe(true);
    }
    expect(await runtime.loadState(gateId)).not.toBeNull();

    // A run that ends now is not a candidate at the real clock: nothing is reclaimed too early.
    await (await start(DoneFlow, id("fresh"))).waitForCompletion();
    const early = await runRetentionPass({
      lifecycle,
      candidates: mine(candidates(Date.now() - TTL)),
      policy,
      pin,
      apply: true,
    });
    expect(early.scanned).toBe(0);
    expect(await exists(id("fresh"))).toBe(true);
  });

  it("the advisory lock admits one holder at a time and releases on completion", async () => {
    const lock = postgresAdvisoryPassLock(app);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => {};
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const first = lock.tryRun(async () => {
      entered();
      await held;
      return "first";
    });
    await inside;
    expect(await lock.tryRun(async () => "second")).toEqual({ ran: false });
    release();
    expect(await first).toEqual({ ran: true, value: "first" });
    expect(await lock.tryRun(async () => "third")).toEqual({ ran: true, value: "third" });
  });

  it("the approval lookup answers for a row and only for a row", async () => {
    const owns = postgresApprovalOwnsExecution(app);
    expect(await owns(namedGateId)).toBe(true);
    expect(await owns(id("old"))).toBe(false);
  });
});

describe("the bounded walk over the real log", () => {
  it("pages by keyset: a page never covers more than its limit, and a cursor resumes after it", async () => {
    const scan = postgresRetentionScan(loom);
    const names = ["w1", "w2", "w3"].map(id);
    for (const n of names) {
      cleanup.push(n);
      await (await start(DoneFlow, n)).waitForCompletion();
    }
    const first = await scan(FUTURE, undefined, 2);
    expect(first.covered).toBe(2);
    expect(first.idle.length).toBeLessThanOrEqual(2);
    expect(first.done).toBe(false);
    // every id the walk covers is eventually seen exactly once, in ascending code point order
    const seen: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await scan(FUTURE, after, 50);
      seen.push(...page.idle);
      if (page.done) break;
      after = page.last;
    }
    const mineSeen = seen.filter((x) => x.includes(tag));
    expect(mineSeen).toEqual(expect.arrayContaining(names));
    expect(mineSeen).toEqual([...mineSeen].sort());
    expect(new Set(seen).size).toBe(seen.length);
    // idle is judged on the newest event: nothing started now is idle against the real clock
    const none = await scan(Date.now() - TTL, undefined, 100000);
    expect(none.idle.filter((x) => x.includes(tag))).toEqual([]);
  });

  it("the deletion cap stops a real apply, and the saved cursor resumes it", async () => {
    const names = ["k1", "k2", "k3"].map(id);
    for (const n of names) {
      cleanup.push(n);
      await (await start(DoneFlow, n)).waitForCompletion();
    }
    const lifecycle = new LogLifecycle(storage.eventStore, storage.snapshotStore, {});
    const scan = postgresRetentionScan(loom);
    const cursors = postgresRetentionCursor(app, id("cursor"));
    expect(await cursors.load()).toBeUndefined();

    const stream = scanCandidates({ scan, cutoffMs: FUTURE - TTL, after: `${tag}-k`.slice(0, -1) });
    // only this test's three runs, in order
    const only = async function* (): AsyncIterable<string> {
      for await (const x of stream.ids) if (names.includes(x)) yield x;
    };
    const summary = await runRetentionPass({
      lifecycle,
      candidates: only(),
      policy,
      pin: async () => false,
      apply: true,
      maxReclaim: 2,
      now: FUTURE,
    });
    expect(summary).toMatchObject({ reclaimed: 2, capped: true, lastId: names[1] });
    expect(await exists(names[0]!)).toBe(false);
    expect(await exists(names[1]!)).toBe(false);
    expect(await exists(names[2]!)).toBe(true); // the cap left it for the next pass

    await cursors.save(nextCursor(summary, stream, undefined));
    expect(await cursors.load()).toBe(names[1]);
    await cursors.save(undefined);
    expect(await cursors.load()).toBeUndefined();
    await app.query("DELETE FROM app.retention_cursor WHERE name = $1", [id("cursor")]);
  });
});

// The composed `app.lifecycle` from config.ts - NOT a hand-built LogLifecycle. These fail if
// `durability.retention.pinned` or the `app.supervise(...)` wrap is removed from the config.
describe("the real composed app.lifecycle", () => {
  let real: typeof import("../app/config");
  let closePools: () => Promise<void>;

  beforeAll(async () => {
    real = await import("../app/config");
    closePools = (await import("../app/store/db")).closePools;
  }, 60_000);
  afterAll(async () => {
    await closePools?.();
  });

  async function approvedGateOnApp(executionId: string): Promise<void> {
    cleanup.push(executionId);
    const gate = await real.app.runtime.start(
      ApprovalGateFlow as Parameters<WorkflowRuntime["start"]>[0],
      {
        blueprintId: lineageId,
        versionHash: HASH,
        reportHash: HASH,
        requiredQuorum: 1,
        approvers: ["ana"],
      },
      { executionId }
    );
    await gate.waitForSuspend();
    // The real resume authenticator demands the app's HMAC grant; a cancel gives a terminal run with the
    // same log shape for this test's purpose (it is the pin, not the grant, that is under test).
    await real.app.runtime.cancel(executionId, "retention itest: terminal approval run");
  }

  it("keeps an approval run by id shape and by an app.approvals row, and reclaims a plain run", async () => {
    const byPrefix = `${APPROVAL_EXECUTION_PREFIX}${tag}-cfg`;
    await approvedGateOnApp(byPrefix);
    const byRow = id("cfg-named");
    await app.query(
      `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, execution_id, created_by)
       VALUES ($1, $2, $3, 'r', $4, 'u')`,
      [id("appr-cfg"), lineageId, HASH, byRow]
    );
    await approvedGateOnApp(byRow);
    const plain = id("cfg-plain");
    cleanup.push(plain);
    await (await start(DoneFlow, plain)).waitForCompletion();
    // the plain run must exist in the APP's store too: it is the same database
    expect(await exists(plain)).toBe(true);

    expect(await real.app.lifecycle.evaluate(byPrefix, policy, FUTURE)).toBe("pinned");
    expect(await real.app.lifecycle.evaluate(byRow, policy, FUTURE)).toBe("pinned");
    expect(await real.app.lifecycle.applyRetention(byPrefix, policy, FUTURE)).toBe("pinned");
    expect(await real.app.lifecycle.applyRetention(byRow, policy, FUTURE)).toBe("pinned");
    expect(await real.app.lifecycle.applyRetention(plain, policy, FUTURE)).toBe("reclaimed");
    expect(await exists(byPrefix)).toBe(true);
    expect(await exists(byRow)).toBe(true);
    expect(await exists(plain)).toBe(false);
  });

  it("keeps a finished child its parent is parked on (the app.supervise registration)", async () => {
    const child = id("cfg-child");
    cleanup.push(child);
    await (await start(DoneFlow, child)).waitForCompletion();
    const spy = vi.spyOn(real.registeredChildSupervisor(), "parkedOnChild");
    try {
      spy.mockResolvedValue(true);
      expect(await real.app.lifecycle.evaluate(child, policy, FUTURE)).toBe("pinned");
      expect(spy).toHaveBeenCalledWith(child);
      spy.mockResolvedValue(false);
      expect(await real.app.lifecycle.evaluate(child, policy, FUTURE)).toBe("reclaimable");
    } finally {
      spy.mockRestore();
    }
  });
});
