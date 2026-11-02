import { flow$ } from "@loom/core";
import { EffectRuntime } from "@loom/effect-runtime";
import { postgresPool, postgresStorage } from "@loom/plugin-postgres";
import {
  type FlowRunner,
  LogLifecycle,
  type RegisteredFlow,
  WorkflowRuntime,
} from "@loom/workflow-runtime";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { ApprovalGateFlow } from "../app/flows/approval-gate/flow";
import { GATE_SIGNAL } from "../app/human/effects";
import {
  APPROVAL_EXECUTION_PREFIX,
  approvalEvidencePin,
  genuiRetentionPolicy,
  runRetentionPass,
} from "../app/retention";
import {
  postgresAdvisoryPassLock,
  postgresApprovalOwnsExecution,
  postgresRetentionCandidates,
} from "../app/store/retentionStore";
import { TEST_LOOM_URL, migrateLoomDb } from "./db";

// Retention against the REAL loom schema: the idle-candidate query that reads loom's `events` table
// directly, the app.approvals pin, and the advisory lock. A terminal run past the TTL is removed; the
// approval evidence (named by an app.approvals row, or by its id shape) and a parked run survive.
//
//   cd apps/server && npx vitest run --config vitest.integration.config.ts test/retention.itest.ts

const HOUR = 3_600_000;
const TTL = 30 * 24 * HOUR;
const policy = genuiRetentionPolicy({ ttlMs: TTL, keepLatest: 2 });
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
    versionHash: "v",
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

const exists = async (executionId: string): Promise<boolean> =>
  (await storage.eventStore.read(executionId)).length > 0;

async function* mine(source: AsyncIterable<string>): AsyncIterable<string> {
  for await (const x of source) if (x.includes(tag)) yield x;
}

beforeAll(async () => {
  app = await migrateLoomDb();
  await app.query(
    `INSERT INTO app.blueprint_lineages (id, title, owner_id, genesis_version, head_version)
     VALUES ($1, 't', 'u', 'g', 'h')`,
    [lineageId]
  );
  await app.query(
    `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, execution_id, created_by)
     VALUES ($1, $3, 'v', 'r', $2, 'u')`,
    [id("appr"), namedGateId, lineageId]
  );
});

afterAll(async () => {
  for (const e of [id("old"), id("parked"), id("fresh"), gateId, namedGateId]) {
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
    const candidates = postgresRetentionCandidates(loom);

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
