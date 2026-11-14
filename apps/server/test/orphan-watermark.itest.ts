import { flow$ } from "@loomwork/core";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { postgresPool, postgresStorage } from "@loomwork/plugin-postgres";
import { type FlowRunner, type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { sweepOrphans } from "../app/orphans";
import { postgresSweepWatermark } from "../app/store/orphanWatermark";
import { TEST_LOOM_URL, migrateLoomDb } from "./db";

// The orphan sweep's watermark against the REAL loom schema. `touchedSince` is the one place genUI
// reads loom's `events` table directly (the EventStore SPI cannot say "changed since"), so this is
// the test that fails if a loom schema change moves what that query reads — a test, not a boot.

const runner: FlowRunner<Record<string, never>, { ok: true }> = async () => ({ ok: true });
const DoneFlow: RegisteredFlow = {
  definition: flow$({
    id: "watermark-done",
    name: "completes",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [],
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};

let app: Pool;
const loom = postgresPool({ connectionString: TEST_LOOM_URL, max: 2 });
const storage = postgresStorage({ url: loom });
const runtime = new WorkflowRuntime({
  eventStore: storage.eventStore,
  snapshotStore: storage.snapshotStore,
  effectRuntime: new EffectRuntime(),
  onWarn: () => {},
});
runtime.registerFlow(DoneFlow.definition, DoneFlow.runner);
const tag = `wm-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
// This test's OWN watermark rows: a killed run must never leave a bogus "full" watermark where a dev
// server's next boot sweep would read it. Cleaned by prefix, so a crashed earlier run's rows go too.
const ROW = `itest-${tag}`;
const ROW_PREFIX = "itest-wm-";
const dropRows = (): Promise<unknown> =>
  app.query("DELETE FROM app.orphan_sweep_watermark WHERE name LIKE $1", [`${ROW_PREFIX}%`]);

async function run(executionId: string): Promise<number> {
  const h = await runtime.start(
    DoneFlow as Parameters<WorkflowRuntime["start"]>[0],
    {},
    { executionId }
  );
  await h.waitForCompletion();
  const events = await storage.eventStore.read(executionId);
  return events[events.length - 1]?.timestamp as number;
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const id of it) out.push(id);
  return out;
}

beforeAll(async () => {
  app = await migrateLoomDb();
  await dropRows();
});

afterAll(async () => {
  await dropRows();
  await app.end();
  await storage.eventStore.close();
  await loom.end();
});

describe("the orphan sweep's Postgres watermark", () => {
  it("load is empty until a sweep saves one, and save overwrites", async () => {
    const mark = postgresSweepWatermark({ app, loom, row: ROW });
    expect(await mark.load()).toBeUndefined();
    await mark.save(1_234.9);
    expect(await mark.load()).toBe(1_234);
    await mark.save(5_678);
    expect(await mark.load()).toBe(5_678);
  });

  it("the full-pass state round-trips and is empty until saved", async () => {
    const mark = postgresSweepWatermark({ app, loom, row: `${ROW}-fp` });
    expect(await mark.loadFullPass?.()).toBeUndefined();
    await mark.saveFullPass?.({ atMs: 42, incrementalsSince: 3 });
    expect(await mark.loadFullPass?.()).toEqual({ atMs: 42, incrementalsSince: 3 });
  });

  it("touchedSince names an execution with an event at or after the instant, and not before", async () => {
    const mark = postgresSweepWatermark({ app, loom, row: ROW });
    const id = `${tag}-touched`;
    const last = await run(id);
    expect(await collect(mark.touchedSince(last))).toContain(id);
    expect(await collect(mark.touchedSince(last + 1))).not.toContain(id);
  });

  it("a full sweep writes the watermark; the next sweep is incremental and still sees new work", async () => {
    const mark = postgresSweepWatermark({ app, loom, row: ROW });
    // The FULL pass enumerates this test's executions only: the shared test log holds tens of
    // thousands, and folding them all is exactly the cost the watermark exists to avoid. The rule
    // never claims anything: a dev server may be running against this database.
    const mine = [`${tag}-seed`];
    await run(mine[0] as string);
    const full = await sweepOrphans({
      runtime,
      source: { listExecutions: async () => mine },
      rule: () => undefined,
      watermark: mark,
    });
    expect(full).toMatchObject({ mode: "full", scanned: 1 });
    const saved = await mark.load();
    expect(saved).toBeDefined();

    const id = `${tag}-after`;
    await run(id);
    const seen: string[] = [];
    const next = await sweepOrphans({
      runtime,
      source: { listExecutions: async () => [] },
      rule: (c) => {
        seen.push(c.executionId);
        return undefined;
      },
      watermark: {
        ...mark,
        touchedSince: async function* (since) {
          for await (const x of mark.touchedSince(since)) if (x.startsWith(tag)) yield x;
        },
      },
    });
    expect(next.mode).toBe("incremental");
    // Settled since, so folded and never offered to the rule — but it WAS read from the log.
    expect(next.scanned).toBeGreaterThanOrEqual(1);
    expect(seen).not.toContain(id);
    expect(await collect(mark.touchedSince(saved as number))).toContain(id);
  });
});
