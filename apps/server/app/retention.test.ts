import { flow$ } from "@loom/core";
import { EffectRuntime } from "@loom/effect-runtime";
import { InMemoryAsyncEventStore } from "@loom/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loom/snapshot-runtime";
import {
  type FlowRunner,
  LogLifecycle,
  type RegisteredFlow,
  WorkflowRuntime,
} from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ApprovalGateFlow } from "./flows/approval-gate/flow";
import { GATE_SIGNAL } from "./human/effects";
import {
  APPROVAL_EXECUTION_PREFIX,
  MIN_TTL_MS,
  anyPin,
  approvalEvidencePin,
  describeSummary,
  genuiRetentionPolicy,
  parseDuration,
  parseRetentionSettings,
  runRetentionPass,
  startRetentionSweeper,
} from "./retention";

// What retention may delete and what it must keep, against a REAL WorkflowRuntime + LogLifecycle over
// the in-memory stores (the Postgres side is test/retention.itest.ts). The pins are the point: an
// approval gate's log holds APPROVAL_GRANTED, the durable record of who approved a promotion.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TTL = 30 * DAY;

const done: FlowRunner<unknown, { ok: true }> = async () => ({ ok: true });
const DoneFlow: RegisteredFlow = {
  definition: flow$({
    id: "ret-done",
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
    id: "ret-park",
    name: "parks",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.unknown(),
    steps: [],
  }),
  runner: park,
};

function build(opts: { pinned?: (id: string) => Promise<boolean> | boolean } = {}) {
  const eventStore = new InMemoryAsyncEventStore();
  const snapshotStore = new InMemoryAsyncSnapshotStore();
  const runtime = new WorkflowRuntime({
    eventStore,
    snapshotStore,
    effectRuntime: new EffectRuntime(),
    onWarn: () => {},
  });
  for (const f of [DoneFlow, ParkFlow, ApprovalGateFlow])
    runtime.registerFlow(f.definition, f.runner);
  const lifecycle = new LogLifecycle(eventStore, snapshotStore, {
    ...(opts.pinned !== undefined && { pinned: opts.pinned }),
  });
  const start = async (f: RegisteredFlow, id: string, input: unknown = {}) =>
    runtime.start(f as Parameters<WorkflowRuntime["start"]>[0], input, { executionId: id });
  return { eventStore, snapshotStore, runtime, lifecycle, start };
}

async function* ids(...list: string[]): AsyncIterable<string> {
  for (const id of list) yield id;
}

const policy = genuiRetentionPolicy({ ttlMs: TTL, keepLatest: 2 });
/** Far enough past every run that all of them are older than the TTL. */
const LATER = Date.now() + 2 * TTL;
const noPin = async () => false;

const APPROVAL_INPUT = {
  blueprintId: "bp",
  versionHash: "v",
  reportHash: "r",
  requiredQuorum: 1,
  approvers: ["ana"],
};

describe("parseRetentionSettings", () => {
  it("is OFF with no variable, an empty one, or `off`", () => {
    expect(parseRetentionSettings({})).toBeUndefined();
    expect(parseRetentionSettings({ GENUI_RETENTION_TTL: "" })).toBeUndefined();
    expect(parseRetentionSettings({ GENUI_RETENTION_TTL: "OFF" })).toBeUndefined();
  });

  it("reads a TTL with units or milliseconds and defaults the rest", () => {
    expect(parseRetentionSettings({ GENUI_RETENTION_TTL: "90d" })).toEqual({
      ttlMs: 90 * DAY,
      keepLatest: 2,
      everyMs: 6 * HOUR,
    });
    expect(
      parseRetentionSettings({
        GENUI_RETENTION_TTL: String(2 * HOUR),
        GENUI_RETENTION_SNAPSHOTS_KEEP: "5",
        GENUI_RETENTION_SWEEP_MS: "0",
      })
    ).toEqual({ ttlMs: 2 * HOUR, keepLatest: 5, everyMs: 0 });
  });

  it("refuses a value that is set but wrong, rather than running on a guess", () => {
    for (const bad of ["soon", "-1d", "1.5d", "0", "30"]) {
      expect(() => parseRetentionSettings({ GENUI_RETENTION_TTL: bad }), bad).toThrow();
    }
    expect(() => parseRetentionSettings({ GENUI_RETENTION_TTL: "30m" })).toThrow(/1h floor/);
    expect(MIN_TTL_MS).toBe(HOUR);
    const base = { GENUI_RETENTION_TTL: "7d" };
    expect(() =>
      parseRetentionSettings({ ...base, GENUI_RETENTION_SNAPSHOTS_KEEP: "0" })
    ).toThrow();
    expect(() =>
      parseRetentionSettings({ ...base, GENUI_RETENTION_SNAPSHOTS_KEEP: "1.5" })
    ).toThrow();
    expect(() => parseRetentionSettings({ ...base, GENUI_RETENTION_SWEEP_MS: "1000" })).toThrow();
    expect(() => parseDuration("X", "9999999999999999999d")).toThrow(/out of range/);
  });
});

describe("the policy", () => {
  it("is loom's validated, frozen value, with snapshots.keepLatest and no content section", () => {
    expect(policy).toEqual({ terminalTtlMs: TTL, snapshots: { keepLatest: 2 } });
    expect(Object.isFrozen(policy)).toBe(true);
    expect(policy.content).toBeUndefined();
  });
});

describe("the retention pass", () => {
  it("reclaims a terminal run past the TTL and leaves a parked one alone", async () => {
    const h = build();
    await (await h.start(DoneFlow, "gen-old")).waitForCompletion();
    await (await h.start(ParkFlow, "ask-parked")).waitForSuspend();

    const s = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("gen-old", "ask-parked"),
      policy,
      pin: noPin,
      apply: true,
      now: LATER,
    });

    expect(s).toMatchObject({ scanned: 2, reclaimed: 1, notTerminal: 1, pinned: 0, failed: 0 });
    expect(await h.eventStore.read("gen-old")).toEqual([]);
    expect((await h.eventStore.read("ask-parked")).length).toBeGreaterThan(0);
  });

  it("keeps a terminal run still inside the TTL", async () => {
    const h = build();
    await (await h.start(DoneFlow, "gen-fresh")).waitForCompletion();
    const s = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("gen-fresh"),
      policy,
      pin: noPin,
      apply: true,
      now: Date.now() + HOUR,
    });
    expect(s).toMatchObject({ reclaimed: 0, other: { kept: 1 } });
    expect((await h.eventStore.read("gen-fresh")).length).toBeGreaterThan(0);
  });

  it("a DRY run reports the same count as the apply and deletes nothing", async () => {
    const h = build();
    for (const id of ["a", "b"]) await (await h.start(DoneFlow, id)).waitForCompletion();
    const dry = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("a", "b"),
      policy,
      pin: noPin,
      now: LATER,
    });
    expect(dry).toMatchObject({ apply: false, reclaimed: 2 });
    expect((await h.eventStore.read("a")).length).toBeGreaterThan(0);
    const real = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("a", "b"),
      policy,
      pin: noPin,
      apply: true,
      now: LATER,
    });
    expect(real.reclaimed).toBe(dry.reclaimed);
    expect(await h.eventStore.read("a")).toEqual([]);
  });

  describe("approval evidence is never deleted", () => {
    async function approvedGate(h: ReturnType<typeof build>, id: string): Promise<void> {
      const gate = await h.start(ApprovalGateFlow, id, APPROVAL_INPUT);
      await gate.waitForSuspend();
      const r = await h.runtime.resume(id, {
        eventType: GATE_SIGNAL,
        payload: { status: "approved", votes: [{ approver: "ana", decision: "approve" }] },
      });
      await r.waitForCompletion();
    }

    it("a completed approval-<id> run survives even a lifecycle with NO pin", async () => {
      const h = build(); // pin-less lifecycle: the pass's own gate is what protects it
      await approvedGate(h, `${APPROVAL_EXECUTION_PREFIX}one`);
      const pin = approvalEvidencePin(async () => false);

      const s = await runRetentionPass({
        lifecycle: h.lifecycle,
        candidates: ids(`${APPROVAL_EXECUTION_PREFIX}one`),
        policy,
        pin,
        apply: true,
        now: LATER,
      });

      expect(s).toMatchObject({ reclaimed: 0, pinned: 1 });
      const log = await h.eventStore.read(`${APPROVAL_EXECUTION_PREFIX}one`);
      expect(log.some((e) => e.eventType === "EXECUTION_COMPLETED")).toBe(true);
    });

    it("a run an app.approvals row names is pinned whatever its id looks like", async () => {
      const h = build();
      await approvedGate(h, "legacy-gate-7");
      const named = new Set(["legacy-gate-7"]);
      const pin = approvalEvidencePin(async (id) => named.has(id));
      await (await h.start(DoneFlow, "gen-plain")).waitForCompletion();

      const s = await runRetentionPass({
        lifecycle: h.lifecycle,
        candidates: ids("legacy-gate-7", "gen-plain"),
        policy,
        pin,
        apply: true,
        now: LATER,
      });

      expect(s).toMatchObject({ reclaimed: 1, pinned: 1 });
      expect((await h.eventStore.read("legacy-gate-7")).length).toBeGreaterThan(0);
      expect(await h.eventStore.read("gen-plain")).toEqual([]);
    });

    it("the lifecycle's own `pinned` (config.ts) holds it too, independent of the pass", async () => {
      const pin = approvalEvidencePin(async () => false);
      const h = build({ pinned: pin });
      await approvedGate(h, `${APPROVAL_EXECUTION_PREFIX}two`);
      // the lifecycle alone, no pass-level gate: what `loom:recover`-style callers of app.lifecycle get
      expect(
        await h.lifecycle.applyRetention(`${APPROVAL_EXECUTION_PREFIX}two`, policy, LATER)
      ).toBe("pinned");
      expect((await h.eventStore.read(`${APPROVAL_EXECUTION_PREFIX}two`)).length).toBeGreaterThan(
        0
      );
    });

    it("a pin that THROWS keeps the run: the pass fails that execution, never deletes it", async () => {
      const h = build();
      await (await h.start(DoneFlow, "gen-x")).waitForCompletion();
      const errors: string[] = [];
      const s = await runRetentionPass({
        lifecycle: h.lifecycle,
        candidates: ids("gen-x"),
        policy,
        pin: async () => {
          throw new Error("app database down");
        },
        apply: true,
        now: LATER,
        onError: (id) => errors.push(id),
      });
      expect(s).toMatchObject({ reclaimed: 0, failed: 1 });
      expect(errors).toEqual(["gen-x"]);
      expect((await h.eventStore.read("gen-x")).length).toBeGreaterThan(0);
    });
  });

  it("anyPin ORs in order and short-circuits", async () => {
    const calls: string[] = [];
    const a = async () => {
      calls.push("a");
      return true;
    };
    const b = async () => {
      calls.push("b");
      return false;
    };
    expect(await anyPin(a, b)("x")).toBe(true);
    expect(calls).toEqual(["a"]);
    expect(await anyPin(b, async () => false)("x")).toBe(false);
  });

  it("prunes superseded snapshots of a terminal run that stays, never below keepLatest", async () => {
    const h = build();
    await (await h.start(DoneFlow, "gen-snaps")).waitForCompletion();
    const base = (await h.snapshotStore.loadLatest("gen-snaps")) ?? {
      id: "s0",
      executionId: "gen-snaps",
      workflowId: "ret-done",
      sequence: 1,
      state: (await h.runtime.loadState("gen-snaps"))!,
      createdAt: 1,
    };
    for (const sequence of [1, 2, 3, 4]) {
      await h.snapshotStore.save({ ...base, id: `s${sequence}`, sequence });
    }
    const before = await h.snapshotStore.listSequences?.("gen-snaps");
    expect(before).toEqual(expect.arrayContaining([1, 2, 3, 4]));

    // still inside the TTL: the run is `kept`, so its snapshots are the only thing the pass touches
    const dry = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("gen-snaps"),
      policy,
      pin: noPin,
      now: Date.now() + HOUR,
    });
    expect(dry.snapshotsPruned).toBeGreaterThan(0);
    expect(await h.snapshotStore.listSequences?.("gen-snaps")).toEqual(before);

    const real = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("gen-snaps"),
      policy,
      pin: noPin,
      apply: true,
      now: Date.now() + HOUR,
    });
    expect(real.snapshotsPruned).toBe(dry.snapshotsPruned);
    const after = (await h.snapshotStore.listSequences?.("gen-snaps")) ?? [];
    expect(after.length).toBeGreaterThanOrEqual(2);
    expect(after).toContain(4); // the latest is never pruned
    expect((await h.eventStore.read("gen-snaps")).length).toBeGreaterThan(0);
  });

  it("does not prune the snapshots of a pinned run or a live one", async () => {
    const h = build();
    await (await h.start(ParkFlow, "ask-live")).waitForSuspend();
    const state = (await h.runtime.loadState("ask-live"))!;
    for (const sequence of [10, 11, 12]) {
      await h.snapshotStore.save({
        id: `p${sequence}`,
        executionId: "ask-live",
        workflowId: "ret-park",
        sequence,
        state,
        createdAt: 1,
      });
    }
    const before = await h.snapshotStore.listSequences?.("ask-live");
    const s = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("ask-live"),
      policy,
      pin: noPin,
      apply: true,
      now: LATER,
    });
    expect(s.snapshotsPruned).toBe(0);
    expect(await h.snapshotStore.listSequences?.("ask-live")).toEqual(before);
  });

  it("skips reserved streams and blank ids, and counts a per-run failure without stopping", async () => {
    const h = build();
    await (await h.start(DoneFlow, "ok")).waitForCompletion();
    const boom = {
      evaluate: (id: string, ...rest: [typeof policy, number]) =>
        id === "bad" ? Promise.reject(new Error("fold failed")) : h.lifecycle.evaluate(id, ...rest),
      applyRetention: h.lifecycle.applyRetention.bind(h.lifecycle),
      pruneSnapshots: h.lifecycle.pruneSnapshots.bind(h.lifecycle),
    };
    const s = await runRetentionPass({
      lifecycle: boom,
      candidates: ids("", "__loom_lifecycle__", "bad", "ok"),
      policy,
      pin: noPin,
      apply: true,
      now: LATER,
    });
    expect(s).toMatchObject({ scanned: 2, failed: 1, reclaimed: 1 });
    expect(describeSummary(s)).toMatch(/reclaimed 1.*1 FAILED/);
  });
});

describe("the sweeper", () => {
  const summary = {
    apply: true,
    scanned: 0,
    reclaimed: 0,
    pinned: 0,
    notTerminal: 0,
    other: {},
    snapshotsPruned: 0,
    failed: 0,
  };

  it("runs once after the delay, then on the interval, and stops", async () => {
    let runs = 0;
    const logs: string[] = [];
    const sw = startRetentionSweeper({
      run: async () => {
        runs++;
        return summary;
      },
      everyMs: 20,
      initialDelayMs: 5,
      log: (m) => logs.push(m),
    });
    await new Promise((r) => setTimeout(r, 90));
    sw.stop();
    const seen = runs;
    expect(seen).toBeGreaterThanOrEqual(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(runs).toBe(seen);
    expect(logs[0]).toMatch(/retention \(boot\)/);
  });

  it("does not overlap itself, and a lock held elsewhere skips the pass", async () => {
    let active = 0;
    let max = 0;
    const sw = startRetentionSweeper({
      run: async () => {
        max = Math.max(max, ++active);
        await new Promise((r) => setTimeout(r, 40));
        active--;
        return summary;
      },
      everyMs: 10,
      initialDelayMs: 1,
    });
    await new Promise((r) => setTimeout(r, 120));
    sw.stop();
    expect(max).toBe(1);

    let ran = 0;
    const logs: string[] = [];
    const held = startRetentionSweeper({
      run: async () => {
        ran++;
        return summary;
      },
      everyMs: 0,
      initialDelayMs: 1,
      lock: { tryRun: async () => ({ ran: false }) },
      log: (m) => logs.push(m),
    });
    await new Promise((r) => setTimeout(r, 30));
    held.stop();
    expect(ran).toBe(0);
    expect(logs.join("\n")).toMatch(/another replica/);
  });

  it("a failing pass is logged, not thrown, and the schedule continues", async () => {
    let n = 0;
    const logs: string[] = [];
    const sw = startRetentionSweeper({
      run: async () => {
        if (n++ === 0) throw new Error("db down");
        return summary;
      },
      everyMs: 15,
      initialDelayMs: 1,
      log: (m) => logs.push(m),
    });
    await new Promise((r) => setTimeout(r, 80));
    sw.stop();
    expect(logs[0]).toMatch(/aborted.*db down/);
    expect(n).toBeGreaterThan(1);
  });
});
