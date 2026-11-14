import { flow$ } from "@loomwork/core";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import {
  type FlowRunner,
  LogLifecycle,
  type RegisteredFlow,
  WorkflowRuntime,
} from "@loomwork/workflow-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ApprovalGateFlow } from "./flows/approval-gate/flow";
import { GATE_SIGNAL } from "./human/effects";
import {
  APPROVAL_EXECUTION_PREFIX,
  MAX_STUCK_ABORTS,
  MIN_TTL_MS,
  type ScanFn,
  ScanPageError,
  StuckWalkGuard,
  anyPin,
  approvalEvidencePin,
  describeSummary,
  genuiRetentionPolicy,
  nextCursor,
  parseDuration,
  parseRetentionSettings,
  runRetentionPass,
  scanCandidates,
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

const policy = genuiRetentionPolicy({ ttlMs: TTL });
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
      maxPerPass: 500,
      everyMs: 6 * HOUR,
    });
    expect(
      parseRetentionSettings({
        GENUI_RETENTION_TTL: String(2 * HOUR),
        GENUI_RETENTION_MAX_PER_PASS: "5",
        GENUI_RETENTION_SWEEP_MS: "0",
      })
    ).toEqual({ ttlMs: 2 * HOUR, maxPerPass: 5, everyMs: 0 });
  });

  it("refuses a value that is set but wrong, rather than running on a guess", () => {
    for (const bad of ["soon", "-1d", "1.5d", "0", "30"]) {
      expect(() => parseRetentionSettings({ GENUI_RETENTION_TTL: bad }), bad).toThrow();
    }
    expect(() => parseRetentionSettings({ GENUI_RETENTION_TTL: "30m" })).toThrow(/1h floor/);
    expect(MIN_TTL_MS).toBe(HOUR);
    const base = { GENUI_RETENTION_TTL: "7d" };
    expect(() => parseRetentionSettings({ ...base, GENUI_RETENTION_MAX_PER_PASS: "0" })).toThrow();
    expect(() =>
      parseRetentionSettings({ ...base, GENUI_RETENTION_MAX_PER_PASS: "1.5" })
    ).toThrow();
    expect(() => parseRetentionSettings({ ...base, GENUI_RETENTION_SWEEP_MS: "1000" })).toThrow();
    expect(() => parseDuration("X", "9999999999999999999d")).toThrow(/out of range/);
  });
});

describe("the policy", () => {
  it("is loom's validated, frozen value with only the TTL (no snapshots or content section)", () => {
    expect(policy).toEqual({ terminalTtlMs: TTL });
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

describe("the deletion cap", () => {
  it("stops an apply at the cap, deletes exactly that many, and resumes where it stopped", async () => {
    const h = build();
    const all = ["c1", "c2", "c3", "c4", "c5"];
    for (const id of all) await (await h.start(DoneFlow, id)).waitForCompletion();

    const first = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids(...all),
      policy,
      pin: noPin,
      apply: true,
      maxReclaim: 2,
      now: LATER,
    });
    expect(first).toMatchObject({ reclaimed: 2, capped: true, lastId: "c2" });
    const left = [];
    for (const id of all) if ((await h.eventStore.read(id)).length > 0) left.push(id);
    expect(left).toEqual(["c3", "c4", "c5"]);
    expect(describeSummary(first)).toMatch(/DELETION CAP/);

    // the next pass resumes after lastId and finishes under the cap
    const rest = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids(...all.filter((id) => id > first.lastId!)),
      policy,
      pin: noPin,
      apply: true,
      maxReclaim: 2,
      now: LATER,
    });
    expect(rest).toMatchObject({ reclaimed: 2, capped: true, lastId: "c4" });
  });

  it("a dry run counts what it would delete against the same cap", async () => {
    const h = build();
    for (const id of ["d1", "d2", "d3"]) await (await h.start(DoneFlow, id)).waitForCompletion();
    const s = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("d1", "d2", "d3"),
      policy,
      pin: noPin,
      maxReclaim: 1,
      now: LATER,
    });
    expect(s).toMatchObject({ apply: false, reclaimed: 1, capped: true });
    expect((await h.eventStore.read("d1")).length).toBeGreaterThan(0);
  });

  it("pinned runs do not spend the cap, and a cap below 1 is refused", async () => {
    const h = build();
    for (const id of ["e1", "e2"]) await (await h.start(DoneFlow, id)).waitForCompletion();
    const s = await runRetentionPass({
      lifecycle: h.lifecycle,
      candidates: ids("e1", "e2"),
      policy,
      pin: async (id) => id === "e1",
      apply: true,
      maxReclaim: 1,
      now: LATER,
    });
    expect(s).toMatchObject({ pinned: 1, reclaimed: 1, capped: false });
    await expect(
      runRetentionPass({
        lifecycle: h.lifecycle,
        candidates: ids(),
        policy,
        pin: noPin,
        maxReclaim: 0,
      })
    ).rejects.toThrow(RangeError);
  });
});

describe("the bounded candidate walk", () => {
  // 10 ids; the even ones are idle. Pages are keyset: ids strictly after `after`.
  const all = Array.from({ length: 10 }, (_, i) => `x${i}`);
  const calls: Array<{ after: string | undefined; limit: number }> = [];
  const scan: ScanFn = async (_cutoff, after, limit) => {
    calls.push({ after, limit });
    const rest = all.filter((id) => after === undefined || id > after);
    const page = rest.slice(0, limit);
    return {
      idle: page.filter((_, i) => i % 2 === 0),
      covered: page.length,
      last: page[page.length - 1],
      done: rest.length <= limit,
    };
  };
  const drain = async (it: AsyncIterable<string>): Promise<string[]> => {
    const out: string[] = [];
    for await (const x of it) out.push(x);
    return out;
  };

  it("pages by keyset, never asks for more than pageSize, and reports exhaustion", async () => {
    calls.length = 0;
    const stream = scanCandidates({ scan, cutoffMs: 0, pageSize: 4 });
    expect(await drain(stream.ids)).toEqual(["x0", "x2", "x4", "x6", "x8"].filter((_, i) => i < 5));
    expect(calls.map((c) => c.limit)).toEqual([4, 4, 4]);
    expect(stream.state).toMatchObject({ exhausted: true, covered: 10 });
  });

  it("stops at the scan budget and resumes from the saved position, wrapping at the end", async () => {
    const summary = (over: object) => ({
      apply: true,
      scanned: 0,
      reclaimed: 0,
      pinned: 0,
      notTerminal: 0,
      other: {},
      failed: 0,
      capped: false,
      lastId: undefined as string | undefined,
      ...over,
    });
    const a = scanCandidates({ scan, cutoffMs: 0, pageSize: 4, maxScanned: 4 });
    await drain(a.ids);
    expect(a.state).toMatchObject({ exhausted: false, covered: 4, position: "x3" });
    expect(nextCursor(summary({}), a, undefined)).toBe("x3");

    const b = scanCandidates({ scan, cutoffMs: 0, after: "x3", pageSize: 4, maxScanned: 100 });
    expect((await drain(b.ids))[0]).toBe("x4");
    expect(nextCursor(summary({}), b, "x3")).toBeUndefined(); // ran off the end: start over
    // the deletion cap wins over the walk's own position
    expect(nextCursor(summary({ capped: true, lastId: "x4" }), a, undefined)).toBe("x4");
    expect(nextCursor(summary({ capped: true }), a, "x3")).toBe("x3");
  });
});

describe("the sweeper", () => {
  const passthrough = {
    tryRun: async <T>(fn: () => Promise<T>) => ({ ran: true as const, value: await fn() }),
  };

  it("always runs the pass under the lock it is given (single node included)", async () => {
    let entered = 0;
    const sw = startRetentionSweeper({
      run: async () => summary,
      everyMs: 0,
      initialDelayMs: 1,
      lock: {
        tryRun: async (fn) => {
          entered++;
          return { ran: true, value: await fn() };
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    sw.stop();
    expect(entered).toBe(1);
  });

  const summary = {
    apply: true,
    scanned: 0,
    reclaimed: 0,
    pinned: 0,
    notTerminal: 0,
    other: {},
    capped: false,
    lastId: undefined,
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
      lock: passthrough,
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
      lock: passthrough,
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
      lock: passthrough,
      log: (m) => logs.push(m),
    });
    await new Promise((r) => setTimeout(r, 80));
    sw.stop();
    expect(logs[0]).toMatch(/aborted.*db down/);
    expect(n).toBeGreaterThan(1);
  });
});

describe("a wedged walk", () => {
  it("skips past the page that keeps failing, only after MAX_STUCK_ABORTS in a row at one cursor", () => {
    const g = new StuckWalkGuard();
    const err = new ScanPageError("p9", new Error("statement timeout"));
    for (let i = 1; i < MAX_STUCK_ABORTS; i++) expect(g.failed("p1", err)).toBeUndefined();
    expect(g.failed("p1", err)).toEqual({ skipTo: "p9" });
    // counting starts over after a skip
    expect(g.failed("p9", err)).toBeUndefined();
  });

  it("a different cursor, a success, or an error that cannot name its page resets or never skips", () => {
    const g = new StuckWalkGuard();
    const page = new ScanPageError("p9", new Error("x"));
    g.failed("p1", page);
    g.failed("p1", page);
    expect(g.failed("p2", page)).toBeUndefined(); // moved: counting restarts
    g.failed("p2", page);
    g.succeeded();
    expect(g.failed("p2", page)).toBeUndefined();
    const plain = new Error("ids query timed out");
    for (let i = 0; i < MAX_STUCK_ABORTS + 2; i++) expect(g.failed("p3", plain)).toBeUndefined();
  });
});
