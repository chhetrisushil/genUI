import type { PublicLayoutSchema } from "@genui/shared";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrivateExecutionManifest } from "../app/compose/manifest";
import { legacyFixtures } from "../app/experience/fixtures.test-support";
import { PgContentStore } from "../app/store/content";
import { createDashboard, getCheckpoint, getHead } from "../app/store/dashboards";
import { experienceBlobs, getVersion } from "../app/store/experiences";
import {
  MIGRATION_ID,
  migrateDashboards,
} from "../app/store/migrations/2026-09-23-dashboards-experience";
import { runMigrationCli } from "../app/store/migrations/cli";
import { scripts } from "../app/wiring";
import { migrateLoomDb, resetAppTables } from "./db";

// Part G1 (spec §3.8) against Postgres: the dashboards → Experience migration.

// Toggle for the last case: makes the REVERSE projection report `dependency-not-projected`.
const reverse = vi.hoisted(() => ({ force: false }));
vi.mock("../app/experience/convert", async (importOriginal) => {
  const real = await importOriginal<typeof import("../app/experience/convert")>();
  return {
    ...real,
    experienceToArtifacts: (...args: Parameters<typeof real.experienceToArtifacts>) => {
      const r = real.experienceToArtifacts(...args);
      return reverse.force
        ? {
            ...r,
            findings: [
              ...r.findings,
              { code: "dependency-not-projected", severity: "error" as const, message: "forced" },
            ],
          }
        : r;
    },
  };
});

let pool: Pool;
beforeAll(async () => {
  pool = await migrateLoomDb();
  await resetAppTables(pool);
  const durable = new PgContentStore(pool);
  experienceBlobs.attach(durable);
  scripts.attach(durable);
}, 90_000);
afterAll(async () => {
  await pool?.end();
});

/** One legacy checkpoint row exactly as a pre-6.1 server wrote it: legacy columns only. `saveCheckpoint`
 * dual-writes since D5, so a legacy row is inserted directly. */
async function legacyCheckpoint(
  dashboardId: string,
  seq: number,
  kind: string,
  label: string,
  layout: PublicLayoutSchema,
  manifest: PrivateExecutionManifest,
  parent: string | null,
  editorLabel: string | null = null
): Promise<string> {
  const id = `cp_${dashboardId}_${seq}`;
  await pool.query(
    `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest, parent_checkpoint_id, editor_label)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      dashboardId,
      seq,
      kind,
      label,
      JSON.stringify({ ...layout, blueprintId: dashboardId }),
      JSON.stringify(manifest),
      parent,
      editorLabel,
    ]
  );
  await pool.query(
    "UPDATE app.dashboards SET current_checkpoint_id = $2, status = 'saved' WHERE id = $1",
    [dashboardId, id]
  );
  return id;
}

/** A legacy dashboard: a generate then a visual edit that moves the first widget. */
async function legacyDashboard(
  fx: { ownerId: string; layout: PublicLayoutSchema; manifest: PrivateExecutionManifest },
  genLabel: string,
  editorLabel: string | null = null
) {
  const title =
    typeof fx.layout.title === "string" ? fx.layout.title : fx.layout.title.defaultMessage;
  const id = await createDashboard({ ownerId: fx.ownerId, title });
  const gen = await legacyCheckpoint(
    id,
    0,
    "generate",
    genLabel,
    fx.layout,
    fx.manifest,
    null,
    editorLabel
  );
  const moved = {
    ...fx.layout,
    components: fx.layout.components.map((c, i) =>
      i === 0 ? { ...c, position: { ...c.position, y: c.position.y + 10 } } : c
    ),
  };
  const vis = await legacyCheckpoint(id, 1, "visual", "moved", moved, fx.manifest, gen);
  return { id, gen, vis };
}

const fixture = async (name: string) => {
  const fx = (await legacyFixtures()).find((f) => f.name === name);
  if (fx === undefined) throw new Error(`no fixture ${name}`);
  return fx;
};

describe(MIGRATION_ID, () => {
  it("refuses a live run without --confirm-live", async () => {
    const lines: string[] = [];
    expect(
      await runMigrationCli([], { DATABASE_URL_LOOM: "postgres://unused" }, (l) => lines.push(l))
    ).toBe(2);
    expect(lines.join("\n")).toMatch(/--confirm-live/);
  });

  it("dry run converts nothing and reports every row; live run converts, verifies and re-points; unconvertible rows stay legacy; a re-run touches only them", async () => {
    await resetAppTables(pool);
    // `a`: written since the privacy rulings (neutral label, the prompt in editor_label).
    const a = await legacyDashboard(
      await fixture("offline-plan"),
      "Generated dashboard",
      "sales & inventory overview"
    );
    const b = await legacyDashboard(await fixture("dangling-dependency"), "a stock check");
    const c = await legacyDashboard(await fixture("unpinned-tool"), "revenue");

    const dry = await migrateDashboards(pool, { dryRun: true });
    expect(dry.scanned).toBe(6);
    expect(dry.converted).toBe(0);
    expect(dry.failed).toBe(2); // c's two rows: no schema pin, never invented
    expect(dry.rows.find((r) => r.dashboardId === b.id)?.findings.map((f) => f.code)).toContain(
      "unresolved-template"
    );
    expect(dry.rows.find((r) => r.dashboardId === c.id)?.findings.map((f) => f.code)).toContain(
      "schema-unpinned"
    );
    // A dry run reports the versions it WOULD write, and still runs the reverse check.
    expect(dry.rows.filter((r) => r.versionHash !== undefined)).toHaveLength(4);
    expect(dry.notDualWritable).toBe(0);
    expect(dry.rows.filter((r) => r.dualWritable === false)).toEqual([]);
    expect((await getHead(a.id))?.versionHash).toBeUndefined(); // nothing written
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM app.experience_versions")).rows[0].n
    ).toBe(0);
    expect(
      (await pool.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])).rows
    ).toHaveLength(0);

    const live = await migrateDashboards(pool, { dryRun: false, batchSize: 1 });
    expect(live.converted).toBe(4);
    expect(live.failed).toBe(2);
    expect(live.notDualWritable).toBe(0);
    // The dry run predicted the live hashes exactly.
    for (const r of live.rows.filter((x) => x.versionHash !== undefined))
      expect(dry.rows.find((d) => d.checkpointId === r.checkpointId)?.versionHash).toBe(
        r.versionHash
      );

    const head = await getHead(a.id);
    expect(head?.versionHash).toMatch(/^sha256:/);
    const exp = await getVersion(head?.versionHash as string);
    expect(exp.intent).toEqual({ objective: "sales & inventory overview", source: "user" }); // once per dashboard, from the generate row's prompt
    expect(exp.experienceId).toBe(a.id);
    const gen = await getCheckpoint(a.gen);
    expect(gen?.versionHash).toMatch(/^sha256:/);
    expect(gen?.versionHash).not.toBe(head?.versionHash); // the visual edit is a different artifact
    expect(exp.parents).toEqual([gen?.versionHash]); // parented on the parent row's hash
    expect((await getVersion(gen?.versionHash as string)).parents).toEqual([]);
    expect(head?.fields?.title).toBeDefined();
    // b converted despite its finding; c stayed legacy on both rows.
    expect((await getHead(b.id))?.versionHash).toMatch(/^sha256:/);
    expect((await getHead(c.id))?.versionHash).toBeUndefined();
    expect((await getCheckpoint(c.gen))?.versionHash).toBeUndefined();
    // b's intent is its own generate label (pre-ruling row: `label` IS the prompt).
    expect((await getVersion((await getHead(b.id))?.versionHash as string)).intent.objective).toBe(
      "a stock check"
    );

    const again = await migrateDashboards(pool, { dryRun: false });
    expect(again.scanned).toBe(2); // idempotent: only the refused rows are read again
    expect(again.converted).toBe(0);
    expect(again.failed).toBe(2);
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM app.checkpoints WHERE version_hash IS NULL"
        )
      ).rows[0].n
    ).toBe(2);

    const { rows } = await pool.query("SELECT id FROM app.schema_migrations WHERE id = $1", [
      MIGRATION_ID,
    ]);
    expect(rows).toHaveLength(1);
    // Old columns still there (dropped by a LATER migration).
    const cols = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'checkpoints'"
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(
      expect.arrayContaining(["public_layout", "private_manifest", "version_hash", "fields"])
    );
  });

  it("the CLI: --dry-run reports without writing and exits 1 while a row fails; --report writes the JSON", async () => {
    await resetAppTables(pool);
    const c = await legacyDashboard(await fixture("unpinned-tool"), "revenue");
    const lines: string[] = [];
    const out = `${process.env.TMPDIR ?? "/tmp"}/genui-migrate-dashboards-${process.pid}.json`;
    const url = pool.options.connectionString as string;
    const code = await runMigrationCli(
      ["--dry-run", "--report", out, "--database-url", url],
      {},
      (l) => lines.push(l)
    );
    expect(code).toBe(1);
    expect(lines.join("\n")).toMatch(/DRY RUN: scanned 2, would convert 0, failed 2/);
    const report = JSON.parse((await import("node:fs")).readFileSync(out, "utf8"));
    expect(report.failed).toBe(2);
    (await import("node:fs")).unlinkSync(out);
    expect((await getCheckpoint(c.gen))?.versionHash).toBeUndefined();
  });

  it("the reverse check runs on every mode: a row whose only reverse blocker is dependency-not-projected converts, and counts as notDualWritable", async () => {
    await resetAppTables(pool);
    // No legacy row can produce this through the shipped FORWARD converter (a path-less step
    // reference is rewritten or reported forward, and every other un-owned inlined step reverses
    // as a component-less node): the blocker only arises from an Experience edited after
    // conversion (roundTrip.test.ts). So the reverse projection is forced to report it, which
    // proves the migration's wiring: converts anyway, flags, counts — on a dry run too.
    const d = await legacyDashboard(await fixture("offline-plan"), "kept dependency");
    reverse.force = true;
    try {
      const dry = await migrateDashboards(pool, { dryRun: true });
      expect(dry.failed).toBe(0);
      expect(dry.notDualWritable).toBe(2);
      const flagged = dry.rows.filter((r) => r.dashboardId === d.id && r.dualWritable === false);
      expect(flagged).toHaveLength(2);
      expect(flagged[0]?.versionHash).toMatch(/^sha256:/);
      expect((await getHead(d.id))?.versionHash).toBeUndefined();
      const live = await migrateDashboards(pool, { dryRun: false });
      expect(live.converted).toBe(2); // forward-only: still converts
      expect(live.notDualWritable).toBe(2);
    } finally {
      reverse.force = false;
    }
    expect((await getHead(d.id))?.versionHash).toMatch(/^sha256:/);
  });
});
