import { describe, expect, it } from "vitest";
import {
  SAMPLE_SIZE,
  SCHEMA_GENERATION_ID,
  SchemaGenerationRefused,
  assertSchemaGeneration,
  readSchemaGeneration,
  refusalMessage,
} from "./schemaGeneration";

// The dashboard boot guard (6.3 D1b, U-S), DB-free: a fake `Queryable` answers the two reads the
// guard makes (is there an archive table? which checkpoints are not converted?) and records the
// one write it may make (the generation marker). The real-database cases are in
// test/schema-generation.itest.ts, including the process-level refusal.

interface Row {
  id: string;
  dashboard_id: string;
  no_version: boolean;
  archived: boolean;
}

function fake(rows: Row[], opts: { archiveTable?: boolean } = {}) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const reads: string[] = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes("to_regclass"))
        return { rows: [{ t: opts.archiveTable === true ? "app.legacy_archive" : null }] };
      if (sql.trim().startsWith("INSERT")) {
        writes.push({ sql, params });
        return { rows: [] };
      }
      reads.push(sql);
      return { rows };
    },
  };
  return { db: db as never, writes, reads };
}

const row = (id: string, over: Partial<Row> = {}): Row => ({
  id,
  dashboard_id: `dash_${id}`,
  no_version: true,
  archived: false,
  ...over,
});

describe("the dashboard boot guard", () => {
  it("a database with no unconverted checkpoint boots, and records the generation marker", async () => {
    const f = fake([]);
    const state = await assertSchemaGeneration(f.db);
    expect(state).toMatchObject({ unconverted: 0, archived: 0 });
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]?.params[0]).toBe(SCHEMA_GENERATION_ID);
    expect(f.writes[0]?.sql).toMatch(/ON CONFLICT \(id\) DO NOTHING/);
  });

  it("one unconverted checkpoint REFUSES, writes nothing (not even the marker), and names the fix", async () => {
    const f = fake([row("ck_a")]);
    const err = await assertSchemaGeneration(f.db).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaGenerationRefused);
    const msg = (err as Error).message;
    expect(msg).toMatch(/REFUSING TO START/);
    expect(msg).toContain("ck_a");
    expect(msg).toContain("dash_ck_a");
    expect(msg).toContain("migrate:dashboards");
    expect(msg).toContain("--dry-run");
    expect(msg).toContain("--confirm-live");
    expect(msg).toContain("migrate:status");
    expect(msg).toMatch(/waiver/i);
    expect(msg).toMatch(/Nothing was changed/);
    expect(f.writes).toEqual([]); // a refused boot leaves the database exactly as it was
  });

  it("a waived (archived) checkpoint does not block: the server boots and counts it", async () => {
    const f = fake([row("ck_w", { archived: true })], { archiveTable: true });
    const state = await assertSchemaGeneration(f.db);
    expect(state).toMatchObject({ unconverted: 0, archived: 1 });
    expect(f.writes).toHaveLength(1);
  });

  it("an archived row beside an unconverted one still refuses, and counts only the unconverted", async () => {
    const f = fake([row("ck_w", { archived: true }), row("ck_u")], { archiveTable: true });
    const err = (await assertSchemaGeneration(f.db).catch(
      (e: unknown) => e
    )) as SchemaGenerationRefused;
    expect(err).toBeInstanceOf(SchemaGenerationRefused);
    expect(err.state.unconverted).toBe(1);
    expect(err.message).toContain("ck_u");
    expect(err.message).not.toContain("ck_w");
  });

  it("no archive table means NOTHING is archived: the read does not even mention it", async () => {
    const f = fake([row("ck_a")], { archiveTable: false });
    const s = await readSchemaGeneration(f.db);
    expect(s.unconverted).toBe(1);
    expect(f.reads.join("\n")).not.toContain("legacy_archive");
  });

  it("an archive table makes the read ask for an explicit checkpoint-archive row per subject", async () => {
    const f = fake([], { archiveTable: true });
    await readSchemaGeneration(f.db);
    const sql = f.reads.join("\n");
    expect(sql).toContain("kind = 'checkpoint-archive'");
    expect(sql).toContain("subject_id = c.id");
  });

  it("a version with no dashboard fields is unconverted too (nothing can serve it)", async () => {
    const f = fake([row("ck_f", { no_version: false })]);
    const err = (await assertSchemaGeneration(f.db).catch(
      (e: unknown) => e
    )) as SchemaGenerationRefused;
    expect(err.state.sample[0]).toMatchObject({ checkpointId: "ck_f", reason: "no-fields" });
    expect(err.message).toMatch(/no dashboard fields/);
  });

  it("the message names a bounded sample and the full count", () => {
    const rows = Array.from({ length: SAMPLE_SIZE + 5 }, (_, i) => row(`ck_${i}`));
    const state = {
      unconverted: rows.length,
      sample: rows.slice(0, SAMPLE_SIZE).map((r) => ({
        checkpointId: r.id,
        dashboardId: r.dashboard_id,
        reason: "no-version" as const,
      })),
      archived: 0,
    };
    const msg = refusalMessage(state);
    expect(msg).toContain(`${SAMPLE_SIZE + 5} dashboard checkpoint(s)`);
    expect(msg).toContain("and 5 more");
    expect(msg).not.toContain(`ck_${SAMPLE_SIZE}`); // past the sample
  });

  it("fails CLOSED: a read that errors is an error, never a pass", async () => {
    const db = {
      query: async () => {
        throw new Error("connection lost");
      },
    };
    await expect(assertSchemaGeneration(db as never)).rejects.toThrow(/connection lost/);
  });
});
