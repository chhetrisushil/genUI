import { flow$, handler$, step$ } from "@loom/core";
import { EffectRuntime } from "@loom/effect-runtime";
import { InMemoryAsyncEventStore } from "@loom/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loom/snapshot-runtime";
import { type FlowRunner, type RegisteredFlow, WorkflowRuntime } from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type FullPassState,
  type SweepWatermark,
  clusteredRule,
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
