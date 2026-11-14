import { flow$, handler$, step$ } from "@loomwork/core";
import { EffectRuntime } from "@loomwork/effect-runtime";
import {
  InMemoryAsyncEventStore,
  InMemoryLeaseStore,
  type LeaseStore,
} from "@loomwork/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type FlowRunner, type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type FullPassState,
  type SweepWatermark,
  clusteredPolicy,
  clusteredRule,
  leaseEvidenceRule,
  singleNodeRule,
  startOrphanSweeper,
  sweepOrphans,
} from "./orphans";

// The sweep is exercised the way production meets it: one runtime ("the process
// that died") starts a run and never finishes it; a SECOND runtime over the same
// stores ("the process that booted") sweeps. The execution is not live in the
// sweeping runtime, so `cancel` takes the fence-then-cancel path — the one an
// orphan actually goes through — rather than aborting an in-process handle.

/** A step whose handler never returns: a run interrupted mid-effect. */
const HangStep = step$({
  id: "hang",
  name: "never completes",
  effectClass: "read",
  inputSchema: z.object({}),
  outputSchema: z.object({}),
  handler: handler$(() => new Promise<Record<string, never>>(() => {})),
});
const hangRunner: FlowRunner<Record<string, never>, unknown> = (ctx) => ctx.run(HangStep, {});
const HangFlow: RegisteredFlow = {
  definition: flow$({
    id: "hang-flow",
    name: "hangs",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [HangStep],
    effectClass: "read",
  }),
  runner: hangRunner as FlowRunner<unknown, unknown>,
};

const doneRunner: FlowRunner<Record<string, never>, { ok: true }> = async () => ({ ok: true });
const DoneFlow: RegisteredFlow = {
  definition: flow$({
    id: "done-flow",
    name: "completes",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [],
  }),
  runner: doneRunner as FlowRunner<unknown, unknown>,
};

interface World {
  eventStore: InMemoryAsyncEventStore;
  /** The runtime that started the runs and "died". */
  before: WorkflowRuntime;
  /** A fresh runtime over the same durable state — the rebooted process. */
  after: WorkflowRuntime;
}

function world(): World {
  const eventStore = new InMemoryAsyncEventStore();
  const snapshotStore = new InMemoryAsyncSnapshotStore();
  const build = (): WorkflowRuntime => {
    const rt = new WorkflowRuntime({
      eventStore,
      snapshotStore,
      effectRuntime: new EffectRuntime(),
      onWarn: () => {},
    });
    rt.registerFlow(HangFlow.definition, HangFlow.runner);
    rt.registerFlow(DoneFlow.definition, DoneFlow.runner);
    return rt;
  };
  return { eventStore, before: build(), after: build() };
}

let n = 0;
async function startHanging(w: World, executionId = `hang-${++n}`): Promise<string> {
  await w.before.start(HangFlow as Parameters<WorkflowRuntime["start"]>[0], {}, { executionId });
  // Let the runner reach its step so the fold says `running` with a STEP_STARTED tip.
  for (let i = 0; i < 100; i++) {
    const s = await w.before.loadState(executionId);
    if (s?.status === "running" && s.sequence >= 1) return executionId;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error("hanging run never reached its step");
}

async function startDone(w: World, executionId = `done-${++n}`): Promise<string> {
  const h = await w.before.start(
    DoneFlow as Parameters<WorkflowRuntime["start"]>[0],
    {},
    {
      executionId,
    }
  );
  await h.waitForCompletion();
  return executionId;
}

describe("sweepOrphans on a single node", () => {
  it("retires a run whose newest event predates this boot, with the reason on the log", async () => {
    const w = world();
    const id = await startHanging(w);
    const bootAt = Date.now() + 1; // everything so far happened before "this process"

    const summary = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(bootAt),
    });

    expect(summary).toEqual({
      scanned: 1,
      inFlight: 1,
      orphans: 1,
      retired: 1,
      failed: 0,
      contended: 0,
      unreadable: 0,
      mode: "full",
    });
    const state = await w.after.loadState(id);
    expect(state?.status).toBe("cancelled");
    const events = await w.eventStore.read(id);
    const last = events[events.length - 1];
    expect(last?.eventType).toBe("EXECUTION_CANCELLED");
    expect(String((last?.payload as { reason?: string }).reason)).toMatch(
      /predates this process's boot/
    );
    // Fence-then-cancel: the sweep took a token, so the dead process's next write is a zombie.
    expect(last?.metadata?.fence).toBeGreaterThan(0);
  });

  it("leaves a run this process started alone", async () => {
    const w = world();
    const bootAt = Date.now() - 1; // booted BEFORE the run began
    const id = await startHanging(w);

    const summary = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(bootAt),
    });

    expect(summary).toEqual({
      scanned: 1,
      inFlight: 1,
      orphans: 0,
      retired: 0,
      failed: 0,
      contended: 0,
      unreadable: 0,
      mode: "full",
    });
    expect((await w.after.loadState(id))?.status).toBe("running");
  });

  it("never asks the rule about a settled run", async () => {
    const w = world();
    await startDone(w);
    const asked: string[] = [];

    const summary = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: (c) => {
        asked.push(c.executionId);
        return "should not be reached";
      },
    });

    expect(asked).toEqual([]);
    expect(summary).toEqual({
      scanned: 1,
      inFlight: 0,
      orphans: 0,
      retired: 0,
      failed: 0,
      contended: 0,
      unreadable: 0,
      mode: "full",
    });
  });

  it("dry run reports what it would retire and changes nothing", async () => {
    const w = world();
    const id = await startHanging(w);

    const summary = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(Date.now() + 1),
      dryRun: true,
    });

    expect(summary).toEqual({
      scanned: 1,
      inFlight: 1,
      orphans: 1,
      retired: 0,
      failed: 0,
      contended: 0,
      unreadable: 0,
      mode: "full",
    });
    expect((await w.after.loadState(id))?.status).toBe("running");
  });

  it("counts a cancel that throws as failed and keeps sweeping", async () => {
    const w = world();
    const a = await startHanging(w, "hang-a");
    const b = await startHanging(w, "hang-b");
    const original = w.after.cancel.bind(w.after);
    w.after.cancel = async (id, reason) => {
      if (id === a) throw new Error("store hiccup");
      return original(id, reason);
    };
    const errors: string[] = [];

    const summary = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(Date.now() + 1),
      onError: (id) => errors.push(id),
    });

    expect(errors).toEqual([a]);
    expect(summary).toMatchObject({ orphans: 2, retired: 1, failed: 1 });
    expect((await w.after.loadState(b))?.status).toBe("cancelled");
  });
});

/**
 * The watermark the sweep would keep in Postgres, over the in-memory log: `touchedSince` is the same
 * question — every execution with an event at or after the instant — asked of the events directly.
 */
function memoryWatermark(eventStore: InMemoryAsyncEventStore): SweepWatermark & {
  saved: number[];
  asked: number[];
  fullPass: FullPassState | undefined;
} {
  const saved: number[] = [];
  const asked: number[] = [];
  const self = {
    saved,
    asked,
    fullPass: undefined as FullPassState | undefined,
    load: async () => saved[saved.length - 1],
    save: async (ms: number) => {
      saved.push(ms);
    },
    loadFullPass: async () => self.fullPass,
    saveFullPass: async (state: FullPassState) => {
      self.fullPass = state;
    },
    async *touchedSince(since: number) {
      asked.push(since);
      for (const id of await eventStore.listExecutions()) {
        if ((await eventStore.read(id)).some((e) => e.timestamp >= since)) yield id;
      }
    },
  };
  return self;
}

describe("an incremental sweep", () => {
  it("a complete sweep saves a watermark; the next folds only what was touched since", async () => {
    const w = world();
    const done = [await startDone(w), await startDone(w)];
    const mark = memoryWatermark(w.eventStore);
    // The sweep starts strictly after the settled runs' last event (millisecond clocks tie).
    const settledAt = Math.max(
      ...(await Promise.all(
        done.map(async (id) => (await w.eventStore.read(id)).at(-1)?.timestamp ?? 0)
      ))
    );
    const sweptAt = settledAt + 1;

    const first = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(sweptAt),
      watermark: mark,
      skewMs: 0,
      now: () => sweptAt,
    });
    expect(first).toMatchObject({ mode: "full", scanned: 2 });
    expect(mark.saved).toEqual([sweptAt]);

    // A run the old process left hanging AFTER that sweep: it is touched, so the next one sees it.
    while (Date.now() <= sweptAt) await new Promise((r) => setImmediate(r));
    const hung = await startHanging(w);
    const second = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(Date.now() + 1),
      watermark: mark,
      skewMs: 0,
    });
    expect(second).toMatchObject({ mode: "incremental", scanned: 1, retired: 1 });
    expect(mark.asked).toEqual([mark.saved[0]]);
    expect((await w.after.loadState(hung))?.status).toBe("cancelled");
  });

  it("reaches back by the clock-skew allowance", async () => {
    const w = world();
    const mark = memoryWatermark(w.eventStore);
    await mark.save(1_000_000);
    await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => undefined,
      watermark: mark,
      skewMs: 60_000,
      now: () => 1_000_000 + 1_000,
    });
    expect(mark.asked).toEqual([1_000_000 - 60_000]);
  });

  it("a run the rule declines holds the watermark at its newest event, so a later sweep still sees it", async () => {
    const w = world();
    const id = await startHanging(w);
    const updatedAt = (await w.after.loadState(id))?.updatedAt as number;
    const mark = memoryWatermark(w.eventStore);
    // This sweep starts long after the run's last event: left at "sweep start", the watermark
    // would pass the run and no later sweep would ever fold it again.
    const later = updatedAt + 3_600_000;

    const declined = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => undefined,
      watermark: mark,
      skewMs: 0,
      now: () => later,
    });
    expect(declined).toMatchObject({ inFlight: 1, retired: 0 });
    expect(mark.saved).toEqual([updatedAt]);

    const claimed = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => "retired by the test",
      watermark: mark,
      skewMs: 0,
      now: () => later,
    });
    expect(claimed).toMatchObject({ mode: "incremental", retired: 1 });
    expect((await w.after.loadState(id))?.status).toBe("cancelled");
  });

  it("a cancel that throws holds the watermark too: the run is retried next time", async () => {
    const w = world();
    const id = await startHanging(w);
    const updatedAt = (await w.after.loadState(id))?.updatedAt as number;
    const mark = memoryWatermark(w.eventStore);
    w.after.cancel = async () => {
      throw new Error("store hiccup");
    };
    const s = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => "claim",
      watermark: mark,
      now: () => updatedAt + 3_600_000,
    });
    expect(s).toMatchObject({ failed: 1 });
    expect(mark.saved).toEqual([updatedAt]);
  });

  it("a fold that always throws is skipped and reported, and does not stop the watermark advancing", async () => {
    const w = world();
    const bad = await startDone(w);
    const good = await startDone(w);
    const mark = memoryWatermark(w.eventStore);
    const original = w.after.loadState.bind(w.after);
    w.after.loadState = async (id) => {
      if (id === bad) throw new Error("poisoned history");
      return original(id);
    };
    const errors: string[] = [];
    const s = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => undefined,
      watermark: mark,
      onError: (id) => errors.push(id),
      now: () => 5_000_000_000_000,
    });
    expect(s).toMatchObject({ scanned: 2, unreadable: 1, mode: "full" });
    expect(errors).toEqual([bad]);
    expect(mark.saved).toEqual([5_000_000_000_000]);
    expect(good).not.toBe(bad);
  });

  it("a cancel that keeps failing cannot hold the watermark back past the full-pass age", async () => {
    const w = world();
    const id = await startHanging(w);
    const updatedAt = (await w.after.loadState(id))?.updatedAt as number;
    const mark = memoryWatermark(w.eventStore);
    w.after.cancel = async () => {
      throw new Error("always");
    };
    const age = 7 * 24 * 3_600_000;
    const now = updatedAt + 30 * 24 * 3_600_000;
    await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => "claim",
      watermark: mark,
      now: () => now,
    });
    expect(mark.saved).toEqual([now - age]);
  });

  it("a dry run, or a sweep that aborts, never moves the watermark", async () => {
    const w = world();
    await startHanging(w);
    const mark = memoryWatermark(w.eventStore);
    await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => "claim",
      watermark: mark,
      dryRun: true,
    });
    expect(mark.saved).toEqual([]);

    const broken = {
      listExecutions: async () => {
        throw new Error("connection lost");
      },
    };
    await expect(
      sweepOrphans({ runtime: w.after, source: broken, rule: () => "claim", watermark: mark })
    ).rejects.toThrow(/connection lost/);
    expect(mark.saved).toEqual([]);
  });
});

describe("the insurance full pass", () => {
  const DAY = 24 * 3_600_000;

  it("every Nth sweep is a full pass, then the count restarts", async () => {
    const w = world();
    await startDone(w);
    const mark = memoryWatermark(w.eventStore);
    const modes: string[] = [];
    for (let i = 0; i < 7; i++) {
      const s = await sweepOrphans({
        runtime: w.after,
        source: w.eventStore,
        rule: () => undefined,
        watermark: mark,
        fullEvery: 3,
      });
      modes.push(s.mode);
    }
    expect(modes).toEqual([
      "full",
      "incremental",
      "incremental",
      "full",
      "incremental",
      "incremental",
      "full",
    ]);
  });

  it("a full pass is also forced when the last one is older than the max age", async () => {
    const w = world();
    await startDone(w);
    const mark = memoryWatermark(w.eventStore);
    const t0 = 5_000_000_000_000;
    const run = (now: number) =>
      sweepOrphans({
        runtime: w.after,
        source: w.eventStore,
        rule: () => undefined,
        watermark: mark,
        now: () => now,
      });
    expect((await run(t0)).mode).toBe("full");
    expect((await run(t0 + 6 * DAY)).mode).toBe("incremental");
    expect((await run(t0 + 8 * DAY)).mode).toBe("full");
    expect(mark.fullPass).toEqual({ atMs: t0 + 8 * DAY, incrementalsSince: 0 });
  });

  it("a dry run never counts toward the next full pass", async () => {
    const w = world();
    await startDone(w);
    const mark = memoryWatermark(w.eventStore);
    await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => undefined,
      watermark: mark,
    });
    const before = mark.fullPass;
    await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => undefined,
      watermark: mark,
      dryRun: true,
    });
    expect(mark.fullPass).toEqual(before);
  });
});

describe("a sweep gives way to serving", () => {
  it("yields to the event loop between batches instead of folding the whole log in one turn", async () => {
    const w = world();
    for (let i = 0; i < 6; i++) await startDone(w);
    let folds = 0;
    const original = w.after.loadState.bind(w.after);
    w.after.loadState = async (id) => {
      folds++;
      return original(id);
    };
    // A request arriving while the sweep runs: it must get a turn before the sweep ends. The
    // in-memory store resolves through microtasks alone, so without an explicit yield the whole
    // sweep would finish before this macrotask ever ran.
    let foldsWhenServed = -1;
    setImmediate(() => {
      foldsWhenServed = folds;
    });
    const s = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => undefined,
      batchSize: 2,
    });
    expect(s.scanned).toBe(6);
    expect(foldsWhenServed).toBeGreaterThanOrEqual(0);
    expect(foldsWhenServed).toBeLessThan(6);
  });
});

describe("clusteredRule", () => {
  const c = {
    executionId: "x",
    workflowId: "w",
    status: "running",
    updatedAt: 1_000_000,
    startedAt: 0,
  };

  it("claims a run idle past the threshold, naming both figures", () => {
    const rule = clusteredRule(60_000, () => 1_000_000 + 61_000);
    expect(rule(c)).toMatch(/no event for 61s \(threshold 60s\)/);
  });

  it("leaves a run inside the threshold — a healthy effect is still in flight", () => {
    const rule = clusteredRule(60_000, () => 1_000_000 + 60_000);
    expect(rule(c)).toBeUndefined();
  });

  it("refuses a threshold that would claim everything", () => {
    expect(() => clusteredRule(0)).toThrow(/positive/);
    expect(() => clusteredRule(Number.NaN)).toThrow(/positive/);
  });
});

describe("startOrphanSweeper", () => {
  it("sweeps at boot, logs the outcome, and stops cleanly", async () => {
    const w = world();
    const id = await startHanging(w);
    const lines: string[] = [];

    const sweeper = startOrphanSweeper({
      runtime: w.after,
      source: w.eventStore,
      rule: singleNodeRule(Date.now() + 1),
      everyMs: 60_000,
      log: (m) => lines.push(m),
    });
    const summary = await sweeper.booted;
    sweeper.stop();

    expect(summary?.retired).toBe(1);
    expect((await w.after.loadState(id))?.status).toBe("cancelled");
    expect(lines.some((l) => l.startsWith(`retired orphaned execution ${id}`))).toBe(true);
    expect(
      lines.some((l) => /orphan sweep \(boot, full\): 1 scanned, 1 in flight, 1 retired/.test(l))
    ).toBe(true);
  });
});

// ── Lease evidence (clustered) ───────────────────────────────────────────────

describe("leaseEvidenceRule", () => {
  const TTL = 30_000;
  const STALE = 15 * 60_000;
  // The lease store's clock and the replica's wall clock are DIFFERENT on purpose: the rule must
  // judge expiry on the former only (a skewed replica must not flip a live lease to expired).
  let storeClock: number;
  let replicaClock: number;
  let mono: number;
  let leases: InMemoryLeaseStore;
  const fallback = () => clusteredRule(STALE, () => replicaClock);
  const rule = (store: LeaseStore = leases) =>
    leaseEvidenceRule({
      leases: store,
      fallback: fallback(),
      quietMs: TTL,
      monotonicNow: () => mono,
    });
  const cand = (idleMs: number, id = "e1") => ({
    executionId: id,
    workflowId: "w",
    status: "running",
    updatedAt: replicaClock - idleMs,
    startedAt: 0,
  });

  beforeEach(() => {
    storeClock = 1_000_000_000;
    replicaClock = storeClock;
    mono = 0;
    leases = new InMemoryLeaseStore({ now: () => storeClock });
  });

  it("EXPIRED lease → cancel at once, even though the run is fresh (no 15-minute wait)", async () => {
    await leases.acquire("e1", "node-a", TTL);
    storeClock += TTL + 5_000;
    replicaClock = storeClock;
    const reason = await rule()(cand(1_000));
    expect(reason).toMatch(/heartbeat lease \(owner node-a\) expired 5s ago/);
  });

  it("LIVE lease + idle past the stale threshold → NOT an orphan (the veto)", async () => {
    replicaClock += 2 * STALE;
    await leases.acquire("e1", "node-a", TTL); // renewed "just now" on the store clock
    // The staleness rule alone WOULD claim it ...
    expect(fallback()(cand(STALE + 1))).toBeDefined();
    // ... the live lease vetoes it.
    expect(await rule()(cand(STALE + 1))).toBeUndefined();
  });

  it("NO lease + stale → falls back to the staleness rule → cancel", async () => {
    expect(await rule()(cand(STALE + 1))).toMatch(/no event for \d+s/);
  });

  it("NO lease + fresh → keep (a driver inside loom's lazy grace window)", async () => {
    expect(await rule()(cand(5_000))).toBeUndefined();
  });

  it("judges expiry on the STORE clock, not the replica's (skew cannot expire a live lease)", async () => {
    await leases.acquire("e1", "node-a", TTL);
    replicaClock += 10 * TTL; // this replica's clock races ahead; the store's does not
    expect(await rule()(cand(1_000))).toBeUndefined();
  });

  it("an expired lease from a heuristic ('continue') owner proves nothing → staleness decides", async () => {
    await leases.acquire("e1", "node-a~continue", TTL);
    storeClock += TTL + 1;
    replicaClock = storeClock;
    expect(await rule()(cand(1_000))).toBeUndefined(); // fresh → keep
    expect(await rule()(cand(STALE + 1))).toMatch(/no event for/); // stale → fallback cancels
  });

  it("fails closed on a store error, then waits one TTL before trusting an expired lease", async () => {
    await leases.acquire("e1", "node-a", TTL);
    storeClock += TTL + 1;
    replicaClock = storeClock;
    let broken = true;
    const flaky: LeaseStore = Object.create(leases, {
      get: {
        value: async (id: string) => {
          if (broken) throw new Error("lease store down");
          return leases.get(id);
        },
      },
    });
    const r = rule(flaky);
    await expect(r(cand(1_000))).rejects.toThrow(/lease store down/);
    broken = false;
    // Quiet period: the lease is expired but the outage just ended — a live driver may be
    // about to renew it.
    expect(await r(cand(1_000))).toBeUndefined();
    mono += TTL - 1;
    expect(await r(cand(1_000))).toBeUndefined();
    mono += 2;
    expect(await r(cand(1_000))).toMatch(/expired/);
  });

  it("a store with no `get` cannot tell absent from live → the staleness rule alone", async () => {
    const noGet = Object.create(leases, { get: { value: undefined } }) as LeaseStore;
    await leases.acquire("e1", "node-a", TTL);
    const r = rule(noGet);
    expect(await r(cand(1_000))).toBeUndefined();
    expect(await r(cand(STALE + 1))).toMatch(/no event for/);
  });
});

/** An InMemoryLeaseStore that declares itself cluster-visible (the gate clusteredPolicy applies). */
const clusterScoped = (store: InMemoryLeaseStore): LeaseStore =>
  Object.create(store, { scope: { value: "cluster" } }) as LeaseStore;

describe("sweepOrphans with lease evidence", () => {
  const TTL = 30_000;

  /** A sweeping runtime whose heartbeat keeper reads `leases`, over the dead process's event store. */
  function sweeperOver(
    w: World,
    leases: LeaseStore,
    heartbeatExtra?: { onStoreError?: "stop" | "continue" }
  ): WorkflowRuntime {
    const rt = new WorkflowRuntime({
      eventStore: w.eventStore,
      snapshotStore: new InMemoryAsyncSnapshotStore(),
      effectRuntime: new EffectRuntime(),
      heartbeat: { leaseStore: leases, ttlMs: TTL, nodeId: "sweeper", ...(heartbeatExtra ?? {}) },
      onWarn: () => {},
    });
    rt.registerFlow(HangFlow.definition, HangFlow.runner);
    return rt;
  }

  it("cancels a run whose lease expired, even though its newest event is fresh", async () => {
    const w = world();
    const id = await startHanging(w);
    let clock = Date.now();
    const leases = new InMemoryLeaseStore({ now: () => clock });
    await leases.acquire(id, "dead-node", TTL);
    clock += TTL + 1_000;
    const rt = sweeperOver(w, leases);
    // The idle floor (I5) is exercised separately; here the run is judged purely on its lease.
    const policy = {
      rule: leaseEvidenceRule({
        leases,
        fallback: clusteredRule(15 * 60_000),
        quietMs: TTL,
      }),
      claim: (executionId: string) => rt.acquireDriverLease(executionId),
    };

    const summary = await sweepOrphans({ runtime: rt, source: w.eventStore, ...policy });

    expect(summary).toMatchObject({ orphans: 1, retired: 1, contended: 0, failed: 0 });
    expect((await rt.loadState(id))?.status).toBe("cancelled");
    // The sweep's claim was released; nothing is left behind to read as live.
    expect(await leases.get(id)).toBeNull();
  });

  it("leaves a run with a live lease alone, even when it is idle past the threshold", async () => {
    const w = world();
    const id = await startHanging(w);
    const leases = new InMemoryLeaseStore();
    await leases.acquire(id, "live-node", 10 * 60_000);
    const rt = sweeperOver(w, clusterScoped(leases));
    // Threshold 1 ms: by the staleness rule alone this run is long overdue.
    await new Promise((r) => setTimeout(r, 5));
    const policy = clusteredPolicy(rt, 1);

    const summary = await sweepOrphans({ runtime: rt, source: w.eventStore, ...policy });

    expect(summary).toMatchObject({ inFlight: 1, orphans: 0, retired: 0 });
    expect((await rt.loadState(id))?.status).toBe("running");
  });

  it("falls back to staleness with no lease: stale → cancelled, fresh → kept", async () => {
    const w = world();
    const stale = await startHanging(w);
    await new Promise((r) => setTimeout(r, 15));
    const fresh = await startHanging(w);
    const rt = sweeperOver(w, clusterScoped(new InMemoryLeaseStore()));
    const policy = clusteredPolicy(rt, 10);

    const summary = await sweepOrphans({ runtime: rt, source: w.eventStore, ...policy });

    expect(summary.retired).toBe(1);
    expect((await rt.loadState(stale))?.status).toBe("cancelled");
    expect((await rt.loadState(fresh))?.status).toBe("running");
  });

  it("claims before it cancels: a node that took the lease after the read wins, the run survives", async () => {
    const w = world();
    const id = await startHanging(w);
    const clock = Date.now();
    const leases = new InMemoryLeaseStore({ now: () => clock });
    const rt = sweeperOver(w, leases);
    // The rule saw an expired lease ...
    const rule = async () => "lease expired";
    // ... but by the claim another node has resumed the run and holds a live lease.
    const claim = async (executionId: string) => {
      await leases.acquire(executionId, "resumer", TTL);
      return rt.acquireDriverLease(executionId);
    };

    const summary = await sweepOrphans({ runtime: rt, source: w.eventStore, rule, claim });

    expect(summary).toMatchObject({ orphans: 1, retired: 0, contended: 1, failed: 0 });
    expect((await rt.loadState(id))?.status).toBe("running");
  });

  it("a rule that throws fails closed: reported, counted failed, run left, sweep continues", async () => {
    const w = world();
    const a = await startHanging(w);
    const b = await startHanging(w);
    const errors: string[] = [];
    let calls = 0;
    const summary = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: async () => {
        if (++calls === 1) throw new Error("lease store down");
        return "orphan";
      },
      onError: (id) => errors.push(id),
    });
    expect(summary).toMatchObject({ failed: 1, retired: 1 });
    expect(errors).toHaveLength(1);
    const states = [(await w.after.loadState(a))?.status, (await w.after.loadState(b))?.status];
    expect(states.sort()).toEqual(["cancelled", "running"]);
  });

  it("clusteredPolicy without a heartbeat keeper is the staleness rule alone, with no claim", () => {
    const w = world();
    const policy = clusteredPolicy(w.after, 60_000);
    expect(policy.claim).toBeUndefined();
  });
});

describe("lease-evidence hardening", () => {
  const TTL = 30_000;
  const build = (
    w: World,
    leases: LeaseStore,
    extra?: { onStoreError?: "stop" | "continue" }
  ): WorkflowRuntime => {
    const rt = new WorkflowRuntime({
      eventStore: w.eventStore,
      snapshotStore: new InMemoryAsyncSnapshotStore(),
      effectRuntime: new EffectRuntime(),
      heartbeat: { leaseStore: leases, ttlMs: TTL, nodeId: "sweeper", ...(extra ?? {}) },
      onWarn: () => {},
    });
    rt.registerFlow(HangFlow.definition, HangFlow.runner);
    return rt;
  };
  const cand = (updatedAt: number) => ({
    executionId: "e1",
    workflowId: "w",
    status: "running",
    updatedAt,
    startedAt: 0,
  });

  it("I5: an expired lease needs the run to be idle for the floor — a still-writing run is kept", async () => {
    let clock = 1_000_000_000;
    const leases = new InMemoryLeaseStore({ now: () => clock });
    await leases.acquire("e1", "node-a", TTL);
    clock += TTL + 1;
    const rule = leaseEvidenceRule({
      leases,
      fallback: clusteredRule(15 * 60_000, () => clock),
      quietMs: TTL,
      expiredIdleMs: 2 * TTL,
      now: () => clock,
    });
    expect(await rule(cand(clock - 5_000))).toBeUndefined(); // wrote 5 s ago: not abandoned
    expect(await rule(cand(clock - 2 * TTL - 1))).toMatch(/expired/); // silent past the floor
  });

  it("I4: heuristic keeper or non-cluster store → staleness alone, no claim", () => {
    const w = world();
    const process = build(w, new InMemoryLeaseStore()); // scope "process"
    expect(clusteredPolicy(process, 60_000).claim).toBeUndefined();
    const heuristic = build(w, clusterScoped(new InMemoryLeaseStore()), {
      onStoreError: "continue",
    });
    expect(clusteredPolicy(heuristic, 60_000).claim).toBeUndefined();
    const ok = build(w, clusterScoped(new InMemoryLeaseStore()));
    expect(clusteredPolicy(ok, 60_000).claim).toBeDefined();
  });

  it("a store with no storeNow() is never judged on the replica's clock: staleness alone", async () => {
    const leases = new InMemoryLeaseStore();
    await leases.acquire("e1", "node-a", TTL);
    const noClock = Object.create(leases, { storeNow: { value: undefined } }) as LeaseStore;
    const rule = leaseEvidenceRule({
      leases: noClock,
      fallback: clusteredRule(60_000, () => 1_000_000 + 61_000),
      quietMs: TTL,
    });
    // Fallback decides: stale → cancel, regardless of the (live) lease.
    expect(await rule({ ...cand(1_000_000), executionId: "e1" })).toMatch(/no event for/);
    expect(await rule({ ...cand(1_000_000 + 30_000), executionId: "e1" })).toBeUndefined();
  });

  it("after a storeNow() error an expired lease is not trusted until one TTL after the first good read", async () => {
    let clock = 1_000_000_000;
    let mono = 0;
    const leases = new InMemoryLeaseStore({ now: () => clock });
    await leases.acquire("e1", "node-a", TTL);
    clock += TTL + 1;
    let broken = true;
    const flaky = Object.create(leases, {
      storeNow: {
        value: async () => {
          if (broken) throw new Error("clock read failed");
          return clock;
        },
      },
    }) as LeaseStore;
    const rule = leaseEvidenceRule({
      leases: flaky,
      fallback: () => undefined,
      quietMs: TTL,
      monotonicNow: () => mono,
    });
    const c = cand(0);
    await expect(rule(c)).rejects.toThrow(/clock read failed/);
    broken = false;
    expect(await rule(c)).toBeUndefined(); // first good read opens the quiet period
    mono += TTL - 1;
    expect(await rule(c)).toBeUndefined(); // still inside it
    mono += 2;
    expect(await rule(c)).toMatch(/expired/); // trusted after one TTL
  });

  it("clusteredPolicy wires the 2-TTL silence floor: expired + silent < 2 TTLs kept, > 2 TTLs cancelled", async () => {
    const w = world();
    const id = await startHanging(w);
    const state = await w.after.loadState(id);
    const wrote = state?.updatedAt ?? 0;
    const real = Date.now;
    const leases = new InMemoryLeaseStore();
    const rt = build(w, clusterScoped(leases));
    await leases.acquire(id, "dead-node", 1); // already expired
    await new Promise((r) => setTimeout(r, 5));
    const { rule } = clusteredPolicy(rt, 15 * 60_000);
    const c = {
      executionId: id,
      workflowId: "w",
      status: "running",
      updatedAt: wrote,
      startedAt: 0,
    };
    try {
      Date.now = () => wrote + 2 * TTL - 1_000;
      expect(await rule(c)).toBeUndefined();
      Date.now = () => wrote + 2 * TTL + 1_000;
      expect(await rule(c)).toMatch(/expired/);
    } finally {
      Date.now = real;
    }
  });

  it("a store whose storeNow() throws fails closed", async () => {
    const leases = new InMemoryLeaseStore();
    await leases.acquire("e1", "node-a", TTL);
    const broken = Object.create(leases, {
      storeNow: {
        value: async () => {
          throw new Error("clock read failed");
        },
      },
    }) as LeaseStore;
    const rule = leaseEvidenceRule({ leases: broken, fallback: () => "stale", quietMs: TTL });
    await expect(rule(cand(0))).rejects.toThrow(/clock read failed/);
  });

  it("clusteredPolicy through the real acquireDriverLease: a live FOREIGN lease is never cancelled", async () => {
    const w = world();
    const id = await startHanging(w);
    const leases = new InMemoryLeaseStore();
    // The rule is forced to claim it (it saw an expired lease); a foreign owner took it since.
    const rt = build(w, clusterScoped(leases));
    await leases.acquire(id, "foreign", 10 * 60_000);
    const { claim } = clusteredPolicy(rt, 60_000);
    const summary = await sweepOrphans({
      runtime: rt,
      source: w.eventStore,
      rule: () => "forced",
      ...(claim !== undefined && { claim }),
    });
    expect(summary).toMatchObject({ orphans: 1, retired: 0, contended: 1 });
    expect((await rt.loadState(id))?.status).toBe("running");
  });

  it("I7: a run this process drives is never claimed (drivesLocally guard)", async () => {
    const w = world();
    const id = await startHanging(w);
    const rt = build(w, clusterScoped(new InMemoryLeaseStore()));
    const { claim } = clusteredPolicy(rt, 60_000);
    // Pin the @internal coupling: the method must exist on the runtime.
    expect(typeof rt.drivesLocally).toBe("function");
    let driven = true;
    rt.drivesLocally = () => driven;
    expect(await claim?.(id)).toBeNull();
    driven = false;
    const hold = await claim?.(id);
    expect(hold).not.toBeNull();
    await hold?.release();
  });

  it("I6: a cancel that throws FORGETS the claim (row left to expire); a clean cancel releases", async () => {
    const w = world();
    const id = await startHanging(w);
    const calls: string[] = [];
    const hold = {
      release: async () => void calls.push("release"),
      forget: () => void calls.push("forget"),
    };
    const failing = {
      ...w.after,
      cancel: async () => {
        throw new Error("boom");
      },
    } as unknown as WorkflowRuntime;
    const s1 = await sweepOrphans({
      runtime: Object.assign(Object.create(w.after), { cancel: failing.cancel }),
      source: w.eventStore,
      rule: () => "orphan",
      claim: async () => hold,
    });
    expect(s1).toMatchObject({ failed: 1, retired: 0 });
    expect(calls).toEqual(["forget"]);
    calls.length = 0;
    const s2 = await sweepOrphans({
      runtime: w.after,
      source: w.eventStore,
      rule: () => "orphan",
      claim: async () => hold,
    });
    expect(s2.retired).toBe(1);
    expect(calls).toEqual(["release"]);
    expect((await w.after.loadState(id))?.status).toBe("cancelled");
  });
});
