import { execFile } from "node:child_process";
import * as path from "node:path";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDashboard, deleteDashboard } from "../app/store/dashboards";
import {
  SCHEMA_GENERATION_ID,
  SchemaGenerationRefused,
  assertSchemaGeneration,
} from "../app/store/schemaGeneration";
import { TEST_DOMAIN_URL, TEST_LOOM_URL, migrateLoomDb, seedDomainDb } from "./db";

// The dashboard boot guard (6.3 D1b, user ruling U-S) against Postgres, and at PROCESS level: the
// real `app/main.ts` exits 1 with the fix when an unconverted checkpoint exists, and every other
// itest file boots the real server against this same database - which is the "starts clean" half
// (a guard that refused a healthy database would fail all of them).

// X1 creates `app.legacy_archive` (the V1 plan defines it); the guard only needs its (kind,
// subject_id) key, so the test creates the same shape itself and drops it again if it made it.
const LEGACY_ARCHIVE_DDL = `
CREATE TABLE IF NOT EXISTS app.legacy_archive (
  kind           text        NOT NULL,
  subject_id     text        NOT NULL,
  payload        jsonb       NOT NULL,
  payload_sha256 text        NOT NULL,
  waiver         jsonb,
  archived_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, subject_id)
)`;

let pool: Pool;
const made: string[] = [];

beforeAll(async () => {
  pool = await migrateLoomDb();
  await (await seedDomainDb()).end(); // main.ts sanity-checks the domain seed before the guard runs
  const stale = await pool.query("SELECT 1 FROM app.checkpoints WHERE version_hash IS NULL");
  // The suite before this one must have left the database clean (it is the contract the other
  // itest files rely on); say so plainly rather than failing the first assertion mysteriously.
  expect(stale.rowCount, "an unconverted checkpoint was left in the shared database").toBe(0);
});
afterEach(async () => {
  for (const id of made.splice(0)) await deleteDashboard(id);
  await pool.query("DELETE FROM app.schema_migrations WHERE id = $1", [SCHEMA_GENERATION_ID]);
});
afterAll(async () => {
  await pool?.end();
});

/** A dashboard with one checkpoint as a pre-6.1 server wrote it: legacy columns only. */
async function unconverted(): Promise<{ dashboardId: string; checkpointId: string }> {
  const dashboardId = await createDashboard({ ownerId: "alice", title: "Unconverted" });
  made.push(dashboardId);
  const checkpointId = `cp_gen_${dashboardId}`;
  await pool.query(
    `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest)
     VALUES ($1, $2, 0, 'generate', 'legacy', $3, $4)`,
    [
      checkpointId,
      dashboardId,
      JSON.stringify({ blueprintId: dashboardId, title: "T", components: [] }),
      JSON.stringify({ nodes: [] }),
    ]
  );
  return { dashboardId, checkpointId };
}

const marker = async () =>
  (await pool.query("SELECT id FROM app.schema_migrations WHERE id = $1", [SCHEMA_GENERATION_ID]))
    .rowCount;

describe("assertSchemaGeneration against the real schema", () => {
  it("starts clean without an unconverted row, and records the marker (idempotently)", async () => {
    const state = await assertSchemaGeneration(pool);
    expect(state).toMatchObject({ unconverted: 0 });
    expect(await marker()).toBe(1);
    await assertSchemaGeneration(pool); // a second boot is a no-op write
    expect(await marker()).toBe(1);
  });

  it("refuses with an unconverted row, names it, and writes no marker", async () => {
    const { dashboardId, checkpointId } = await unconverted();
    const err = await assertSchemaGeneration(pool).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SchemaGenerationRefused);
    const msg = (err as Error).message;
    expect(msg).toContain(checkpointId);
    expect(msg).toContain(dashboardId);
    expect(msg).toContain("migrate:dashboards");
    expect(await marker()).toBe(0);
  });

  it("starts again once the row is converted (the documented fix)", async () => {
    const { migrateDashboards } = await import(
      "../app/store/migrations/2026-09-23-dashboards-experience"
    );
    await unconverted();
    await expect(assertSchemaGeneration(pool)).rejects.toBeInstanceOf(SchemaGenerationRefused);
    const report = await migrateDashboards(pool, { dryRun: false });
    expect(report.failed).toBe(0);
    expect((await assertSchemaGeneration(pool)).unconverted).toBe(0);
  });

  it("a row with an explicit checkpoint-archive row in app.legacy_archive does not block", async () => {
    const { checkpointId } = await unconverted();
    const existed = (await pool.query("SELECT to_regclass('app.legacy_archive') AS t")).rows[0].t;
    await pool.query(LEGACY_ARCHIVE_DDL);
    try {
      // An archive row of ANOTHER kind or subject does not waive this checkpoint…
      await pool.query(
        `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256)
         VALUES ('authoring-lineage-remove', $1, '{}', 'x'), ('checkpoint-archive', 'cp_other', '{}', 'x')`,
        [checkpointId]
      );
      await expect(assertSchemaGeneration(pool)).rejects.toBeInstanceOf(SchemaGenerationRefused);
      // …the explicit one does.
      await pool.query(
        `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256)
         VALUES ('checkpoint-archive', $1, '{}', 'x')`,
        [checkpointId]
      );
      expect(await assertSchemaGeneration(pool)).toMatchObject({ unconverted: 0, archived: 1 });
    } finally {
      if (existed === null) await pool.query("DROP TABLE app.legacy_archive");
      else
        await pool.query("DELETE FROM app.legacy_archive WHERE subject_id IN ($1, 'cp_other')", [
          checkpointId,
        ]);
    }
  });
});

describe("the real server process", () => {
  const SERVER_DIR = path.resolve(__dirname, "..");
  const TSX = path.join(SERVER_DIR, "node_modules/.bin/tsx");

  it("exits 1 with the fix when an unconverted checkpoint exists, before listening on anything", async () => {
    const { checkpointId } = await unconverted();
    const result = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = execFile(
        TSX,
        ["app/main.ts"],
        {
          cwd: SERVER_DIR,
          env: {
            ...process.env,
            DATABASE_URL_LOOM: TEST_LOOM_URL,
            DATABASE_URL_DOMAIN: TEST_DOMAIN_URL,
            GENUI_LLM_OFFLINE: "1",
            // Ports the guard must never reach: if it did, these would be bound.
            GENUI_HTTP_PORT: "18981",
            GENUI_MCP_PORT: "18982",
            GENUI_MCP_APPS_PORT: "0",
          },
          timeout: 90_000,
        },
        (_err, stdout, stderr) => resolve({ code: child.exitCode, out: `${stdout}\n${stderr}` })
      );
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain("REFUSING TO START");
    expect(result.out).toContain(checkpointId);
    expect(result.out).toContain("migrate:dashboards");
    expect(result.out).not.toMatch(/HTTP server|listening on/i);
    expect(await marker()).toBe(0);
  }, 120_000);
});
