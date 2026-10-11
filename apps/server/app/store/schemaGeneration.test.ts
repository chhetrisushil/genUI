import { describe, expect, it } from "vitest";
import {
  SAMPLE_SIZE,
  SCHEMA_GENERATION_ID,
  SchemaGenerationRefused,
  type SchemaGenerationState,
  assertSchemaGeneration,
  refusalMessage,
} from "./schemaGeneration";

// The dashboard boot guard (6.3 D1b, U-S), DB-free. A fake `Queryable` returns the rows we hand it
// WHATEVER the SQL says, so it can prove the refusal / marker / message logic and nothing about
// which rows the SQL selects: that (the `fields IS NULL` half, real archive rows, signed waivers)
// is proved against Postgres in test/schema-generation.itest.ts.

interface DropFacts {
  bv: boolean;
  cols: boolean;
  dropped: boolean;
  old_migrations: boolean;
  v_pointers: boolean;
}
const FRESH: DropFacts = {
  bv: false,
  cols: false,
  dropped: false,
  old_migrations: false,
  v_pointers: false,
};

function fake(
  rows: { id: string; dashboard_id: string; no_version: boolean }[],
  facts: DropFacts = FRESH
) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.trim().startsWith("INSERT")) {
        writes.push({ sql, params });
        return { rows: [] };
      }
      // The drop-state read (the only statement that names the legacy objects).
      if (sql.includes("AS old_migrations")) return { rows: [facts] };
      if (sql.includes("to_regclass('app.legacy_archive')")) return { rows: [{ t: null }] };
      return { rows };
    },
  };
  return { db: db as never, writes };
}

const row = (id: string, no_version = true) => ({ id, dashboard_id: `dash_${id}`, no_version });

describe("the dashboard boot guard", () => {
  it("a database with no unconverted checkpoint boots, and records the generation marker", async () => {
    const f = fake([]);
    const state = await assertSchemaGeneration(f.db, {});
    expect(state).toMatchObject({ unconverted: 0, archived: 0, waived: 0 });
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]?.params[0]).toBe(SCHEMA_GENERATION_ID);
    expect(f.writes[0]?.sql).toMatch(/ON CONFLICT \(id\) DO NOTHING/);
  });

  it("one unconverted checkpoint REFUSES, writes nothing (not even the marker), and names the fix", async () => {
    const f = fake([row("ck_a")]);
    const err = await assertSchemaGeneration(f.db, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaGenerationRefused);
    const msg = (err as Error).message;
    expect(msg).toMatch(/REFUSING TO START/);
    expect(msg).toContain("ck_a");
    expect(msg).toContain("dash_ck_a");
    expect(msg).toContain("migrate:dashboards");
    expect(msg).toContain("--dry-run");
    expect(msg).toContain("--confirm-live");
    expect(msg).toContain("migrate:status");
    expect(f.writes).toEqual([]); // a refused boot leaves the database exactly as it was
  });

  it("the message describes the real waiver path, and does not claim the database was untouched", async () => {
    const msg = refusalMessage({
      unconverted: 1,
      sample: [{ checkpointId: "ck_a", dashboardId: "d", reason: "no-version" }],
      archived: 0,
      waived: 0,
      waiverProblems: [],
      dropState: "pre-drop",
    });
    expect(msg).toContain("GENUI_WAIVE_FILE");
    expect(msg).toContain("GENUI_OPERATOR");
    expect(msg).toContain("GENUI_ALLOWED_SIGNERS");
    expect(msg).toContain("ops/waiver-allowed-signers");
    expect(msg).toMatch(/410/);
    expect(msg).not.toMatch(/Nothing was changed in the database/);
    expect(msg).not.toMatch(/archived dashboard version answers 410 and the server starts/);
  });

  it("a rejected waiver input is named in the refusal", () => {
    const state: SchemaGenerationState = {
      unconverted: 1,
      sample: [{ checkpointId: "ck_a", dashboardId: "d", reason: "no-version" }],
      archived: 0,
      waived: 0,
      waiverProblems: ["void waiver checkpoint-archive:ck_a: the subject changed"],
      dropState: "pre-drop",
    };
    expect(refusalMessage(state)).toContain("void waiver checkpoint-archive:ck_a");
  });

  it("a version with no dashboard fields is reported as such (the SQL that finds it is itest-proved)", async () => {
    const f = fake([row("ck_f", false)]);
    const err = (await assertSchemaGeneration(f.db, {}).catch(
      (e: unknown) => e
    )) as SchemaGenerationRefused;
    expect(err.state.sample[0]).toMatchObject({ checkpointId: "ck_f", reason: "no-fields" });
    expect(err.message).toMatch(/no dashboard fields/);
  });

  it("the message names a bounded sample and the full count", () => {
    const rows = Array.from({ length: SAMPLE_SIZE + 5 }, (_, i) => row(`ck_${i}`));
    const state: SchemaGenerationState = {
      unconverted: rows.length,
      sample: rows.slice(0, SAMPLE_SIZE).map((r) => ({
        checkpointId: r.id,
        dashboardId: r.dashboard_id,
        reason: "no-version" as const,
      })),
      archived: 0,
      waived: 0,
      waiverProblems: [],
      dropState: "pre-drop",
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
    await expect(assertSchemaGeneration(db as never, {})).rejects.toThrow(/connection lost/);
  });
});

// G-J: the boot guard's drop-state table (plan 3.6), one case per row. A fake database answers the
// single drop-state read with the facts we hand it; the SQL that computes them is itest-proved
// against a real pre-drop and post-drop database (test/drop-legacy.itest.ts).
describe("the boot guard and the legacy drop (G-J)", () => {
  const facts = (over: Partial<DropFacts>): DropFacts => ({ ...FRESH, ...over });
  const boots = async (f: DropFacts) => {
    const fk = fake([], f);
    const state = await assertSchemaGeneration(fk.db, {});
    return { state, writes: fk.writes };
  };
  const refuses = async (f: DropFacts) => {
    const fk = fake([], f);
    const err = (await assertSchemaGeneration(fk.db, {}).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(SchemaGenerationRefused);
    expect(fk.writes).toEqual([]); // a refused boot writes nothing, not even the marker
    return err.message;
  };

  it("a fresh baseline boots", async () => {
    expect((await boots(FRESH)).state.dropState).toBe("fresh");
  });
  it("pre-drop (blueprint_versions present, drop not recorded) boots and says the drop is pending", async () => {
    const r = await boots(facts({ bv: true, cols: true, old_migrations: true }));
    expect(r.state.dropState).toBe("pre-drop");
    expect(r.writes).toHaveLength(1); // the marker the drop requires
  });
  it("post-drop (drop recorded, old objects gone) boots", async () => {
    expect((await boots(facts({ dropped: true, old_migrations: true }))).state.dropState).toBe(
      "post-drop"
    );
  });
  it("the drop recorded BUT blueprint_versions exists (a restored older dump) refuses", async () => {
    const m = await refuses(facts({ dropped: true, bv: true }));
    expect(m).toMatch(/2026-10-drop-legacy is recorded but app\.blueprint_versions still exist/);
  });
  it("the drop recorded BUT the legacy checkpoint columns exist refuses", async () => {
    expect(await refuses(facts({ dropped: true, cols: true }))).toMatch(
      /legacy checkpoint columns/
    );
  });
  it("blueprint_versions gone with NO drop recorded (dropped by hand) refuses, whichever trace shows it", async () => {
    for (const trace of [{ old_migrations: true }, { cols: true }, { v_pointers: true }] as const)
      expect(await refuses(facts(trace))).toMatch(/dropped by hand/);
  });
});
