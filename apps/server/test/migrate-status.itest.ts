import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PublicLayoutSchema } from "@genui/shared";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrivateExecutionManifest } from "../app/compose/manifest";
import { legacyFixtures } from "../app/experience/fixtures.test-support";
import { PgContentStore } from "../app/store/content";
import { createDashboard } from "../app/store/dashboards";
import { experienceBlobs } from "../app/store/experiences";
import {
  MIGRATION_ID as DASHBOARDS_ID,
  migrateDashboards,
} from "../app/store/migrations/2026-09-23-dashboards-experience";
import {
  MIGRATION_ID as AUTHORING_ID,
  migrateAuthoring,
} from "../app/store/migrations/2026-10-authoring-experience";
import {
  LegacyWorld,
  seedAuthorityWorld,
  seedMainWorld,
  seedQuarantineWorld,
} from "../app/store/migrations/legacySeed.test-support";
import { type StatusReport, migrateStatus } from "../app/store/migrations/status";
import { runStatusCli } from "../app/store/migrations/statusCli";
import { scripts } from "../app/wiring";
import { TEST_LOOM_URL, migrateLoomDb, resetAppTables } from "./db";

// 6.3 V1: `migrate:status` - may the legacy world be dropped? The failure mode that matters is a
// FALSE `readyToDrop`, so every blocker class is SEEDED here and must be named; a clean world is
// true; and status writes nothing. Each detector is revert-checked (see the PR description).

// Fault seam for the one class that cannot be seeded honestly (the census cross-check).
const faults = vi.hoisted(() => ({ extraPointers: 0 }));
vi.mock("../app/store/migrations/2026-10-authoring-experience", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../app/store/migrations/2026-10-authoring-experience")>();
  return {
    ...real,
    verifyAuthoring: async (...a: Parameters<typeof real.verifyAuthoring>) => {
      const v = await real.verifyAuthoring(...a);
      return { ...v, legacyPointers: v.legacyPointers + faults.extraPointers };
    },
  };
});

let pool: Pool;
beforeAll(async () => {
  pool = await migrateLoomDb();
  const durable = new PgContentStore(pool);
  experienceBlobs.attach(durable);
  scripts.attach(durable);
}, 90_000);
afterAll(async () => {
  if (pool !== undefined) {
    await resetAppTables(pool);
    await pool.end();
  }
});

const classes = (s: StatusReport): string[] => [...new Set(s.blockers.map((b) => b.class))].sort();
const OPEN = (s: StatusReport) => s.blockers.filter((b) => !b.waived);

async function legacyCheckpoint(
  dashboardId: string,
  seq: number,
  layout: PublicLayoutSchema,
  manifest: PrivateExecutionManifest,
  parent: string | null
): Promise<string> {
  const id = `cp_${dashboardId}_${seq}`;
  await pool.query(
    `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest, parent_checkpoint_id)
     VALUES ($1, $2, $3, $4, 'p', $5, $6, $7)`,
    [
      id,
      dashboardId,
      seq,
      seq === 0 ? "generate" : "visual",
      JSON.stringify({ ...layout, blueprintId: dashboardId }),
      JSON.stringify(manifest),
      parent,
    ]
  );
  await pool.query(
    "UPDATE app.dashboards SET current_checkpoint_id = $2, status = 'saved' WHERE id = $1",
    [dashboardId, id]
  );
  return id;
}
/** A legacy one-checkpoint dashboard. `refused: true` carries a literal "{{steps.zzz.output}}" argument (a real meaning shift: it stays legacy). */
async function legacyDashboard(refused: boolean): Promise<string> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("fixture gone");
  const manifest: PrivateExecutionManifest = structuredClone(fx.manifest);
  if (refused) {
    const handle = fx.layout.components.find((c) => c.opaqueHandle !== undefined)?.opaqueHandle;
    const n = manifest.nodes.find((x) => x.outputHandle === handle);
    if (n === undefined) throw new Error("fixture changed");
    n.params = { ...n.params, q: "{{steps.zzz.output}}" };
  }
  const title =
    typeof fx.layout.title === "string" ? fx.layout.title : fx.layout.title.defaultMessage;
  const id = await createDashboard({ ownerId: fx.ownerId, title });
  return legacyCheckpoint(id, 0, fx.layout, manifest, null);
}

/** Authoring migrated and recorded (the main legacy world), dashboards migrated and recorded. */
async function cleanWorld(): Promise<void> {
  await resetAppTables(pool);
  await seedMainWorld(new LegacyWorld(pool));
  const a = await migrateAuthoring(pool, { dryRun: false });
  expect(a.recorded).toBe(true);
  const d = await migrateDashboards(pool, { dryRun: false });
  expect(d.failed).toBe(0);
}

async function snapshot(): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename"
  );
  const out: Record<string, string> = {};
  for (const { tablename } of rows) {
    const r = (
      await pool.query(
        `SELECT count(*) AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS d FROM app.${tablename} t`
      )
    ).rows[0];
    out[tablename] = `${r.n}:${r.d}`;
  }
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "genui-status-"));
const waiverFile = (ws: unknown[]): string => {
  const f = path.join(tmp, `w${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(ws));
  return f;
};
const sign = (b: { waiver?: { kind: string; id: string; contentSha256: string } }) => ({
  ...(b.waiver as object),
  reason: "operator reviewed the row and accepts losing it",
  signedBy: "ops-1",
  signedAt: "2026-10-11T00:00:00Z",
});
const cli = async (args: string[]): Promise<{ code: number; out: string }> => {
  const lines: string[] = [];
  const code = await runStatusCli(args, { DATABASE_URL_LOOM: TEST_LOOM_URL }, (l) => lines.push(l));
  return { code, out: lines.join("\n") };
};

describe("migrate:status - the clean world", () => {
  it("readyToDrop is TRUE with no blockers, the CLI exits 0, and status wrote NOTHING", async () => {
    await cleanWorld();
    const before = await snapshot();
    const s = await migrateStatus(pool);
    expect(s.blockers).toEqual([]);
    expect(s.dashboards).toEqual({ recorded: true, convertedAll: true });
    expect(s.authoring).toEqual({ recorded: true, convertedAll: true });
    expect(s.readyToDrop).toBe(true);
    const r = await cli([]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/readyToDrop: true/);
    expect(await snapshot()).toEqual(before);
  }, 120_000);

  it("a world where nothing was ever migrated is NOT ready (both migrations unrecorded)", async () => {
    await resetAppTables(pool);
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual([
      "authoring-migration-unrecorded",
      "dashboards-migration-unrecorded",
    ]);
    expect((await cli([])).code).toBe(1);
  });
});

describe("migrate:status - every blocker class is seeded and named", () => {
  it("dashboards-migration-unrecorded", async () => {
    await cleanWorld();
    await pool.query("DELETE FROM app.schema_migrations WHERE id = $1", [DASHBOARDS_ID]);
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual(["dashboards-migration-unrecorded"]);
  }, 120_000);

  it("authoring-migration-unrecorded", async () => {
    await cleanWorld();
    await pool.query("DELETE FROM app.schema_migrations WHERE id = $1", [AUTHORING_ID]);
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual(["authoring-migration-unrecorded"]);
    expect(OPEN(s)).toHaveLength(1);
  }, 120_000);

  it("checkpoint-unconverted: a CONVERTIBLE row is named and NOT waivable (run the migration); a refused row is named with its reason and a waiver digest", async () => {
    await cleanWorld();
    const convertible = await legacyDashboard(false);
    let s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual(["checkpoint-unconverted"]);
    const c = s.blockers.find((b) => b.subject === convertible);
    expect(c?.detail).toMatch(/convertible-not-migrated/);
    expect(c?.waiver).toBeUndefined();
    const refused = await legacyDashboard(true);
    s = await migrateStatus(pool);
    const r = s.blockers.find((b) => b.subject === refused);
    expect(r?.detail).toMatch(/unprojectable-template/);
    expect(r?.waiver).toMatchObject({ kind: "checkpoint-archive", id: refused });
    expect(r?.waiver?.contentSha256).toMatch(/^[0-9a-f]{64}$/);
  }, 120_000);

  it("authoring-lineage-unmigrated: legacy lineages the rehash never examined", async () => {
    await resetAppTables(pool);
    await seedMainWorld(new LegacyWorld(pool));
    await migrateDashboards(pool, { dryRun: false });
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toContain("authoring-lineage-unmigrated");
    expect(classes(s)).toContain("authoring-migration-unrecorded");
    expect(
      s.blockers
        .filter((b) => b.class === "authoring-lineage-unmigrated")
        .every((b) => b.waiver === undefined)
    ).toBe(true);
  }, 120_000);

  it("authoring-lineage-quarantined + authoring-unmapped-version + authoring-legacy-pointer (+ unrecorded): one unconvertible lineage and its fork", async () => {
    await resetAppTables(pool);
    const q = await seedQuarantineWorld(new LegacyWorld(pool));
    await migrateAuthoring(pool, { dryRun: false });
    await migrateDashboards(pool, { dryRun: false });
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual([
      "authoring-legacy-pointer",
      "authoring-lineage-quarantined",
      "authoring-migration-unrecorded",
      "authoring-unmapped-version",
    ]);
    expect(
      s.blockers
        .filter((b) => b.class === "authoring-lineage-quarantined")
        .map((b) => b.subject)
        .sort()
    ).toEqual(["bp_bad", "bp_forkbad"]);
    expect(s.blockers.find((b) => b.class === "authoring-unmapped-version")?.subject).toBe(
      q.badGenesis
    );
    expect(
      s.blockers.some(
        (b) =>
          b.class === "authoring-legacy-pointer" &&
          /blueprint_lineages\.genesis_version@bp_bad/.test(b.subject)
      )
    ).toBe(true);
    // the exit code is 1 and the output itemizes
    const r = await cli([]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/BLOCKER\] authoring-lineage-quarantined bp_bad/);
    expect(r.out).toMatch(/readyToDrop: false/);
  }, 120_000);

  it("authoring-unmapped-version on a MIGRATED lineage is not waivable", async () => {
    await cleanWorld();
    const lineage = (
      await pool.query(
        "SELECT id FROM app.blueprint_lineages WHERE genesis_version ~ '^sha256:' LIMIT 1"
      )
    ).rows[0].id as string;
    await pool.query(
      `INSERT INTO app.blueprint_versions (version_hash, blueprint_id, parents, layout, providers, vocabulary_floor, meta)
       VALUES ('v_${"a".repeat(40)}', $1, '[]', '{}', '{}', '{}', '{}')`,
      [lineage]
    );
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual(["authoring-unmapped-version"]);
    expect(s.blockers[0]?.waiver).toBeUndefined();
  }, 120_000);

  it("authoring-legacy-pointer: ONE stray v_ pointer in a live table (the census is non-vacuous)", async () => {
    await cleanWorld();
    const ap = (await pool.query("SELECT id FROM app.approvals LIMIT 1")).rows[0]?.id as string;
    expect(ap).toBeDefined();
    await pool.query("UPDATE app.approvals SET version_hash = $2 WHERE id = $1", [
      ap,
      `v_${"b".repeat(40)}`,
    ]);
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toEqual(["authoring-legacy-pointer"]);
    expect(s.blockers[0]?.subject).toMatch(/^approvals\.version_hash@/);
    expect(s.blockers[0]?.detail).toMatch(/1 row/);
  }, 120_000);

  it("authoring-replay-mismatch + authoring-unproven-authority", async () => {
    await resetAppTables(pool);
    const aw = await seedAuthorityWorld(new LegacyWorld(pool));
    await migrateAuthoring(pool, { dryRun: false });
    await migrateDashboards(pool, { dryRun: false });
    const [, twin] = aw.unprovenCollision;
    const twinNew = (
      await pool.query("SELECT new_hash FROM app.authoring_hash_map WHERE old_hash = $1", [twin])
    ).rows[0].new_hash as string;
    await pool.query(
      `INSERT INTO app.blueprint_promotions (id, blueprint_id, version_hash, report_hash, approval_id, action, actor)
       VALUES ('promo_forged', 'bp_cu', $1, 'r_x', 'ap_cu_twin', 'promote', 'mallory')`,
      [twinNew]
    );
    const s = await migrateStatus(pool);
    expect(s.readyToDrop).toBe(false);
    expect(classes(s)).toContain("authoring-replay-mismatch");
    expect(classes(s)).toContain("authoring-unproven-authority");
    expect(
      s.blockers
        .filter((b) => b.class === "authoring-replay-mismatch")
        .map((b) => b.subject)
        .sort()
    ).toEqual(["bp_chain", "bp_s2"]);
    expect(s.blockers.find((b) => b.class === "authoring-unproven-authority")?.subject).toBe(twin);
    expect(s.blockers.find((b) => b.class === "authoring-unproven-authority")?.waiver?.kind).toBe(
      "authoring-authority-dropped"
    );
  }, 180_000);

  it("authoring-census-disagrees: status and verifyAuthoring counting differently is itself a blocker", async () => {
    await cleanWorld();
    faults.extraPointers = 1;
    try {
      const s = await migrateStatus(pool);
      expect(s.readyToDrop).toBe(false);
      expect(classes(s)).toContain("authoring-census-disagrees");
    } finally {
      faults.extraPointers = 0;
    }
  }, 120_000);
});

describe("migrate:status - waivers (signed, content-bound, per subject)", () => {
  it("a refused checkpoint blocks; a matching waiver clears it AND the unrecorded dashboards migration it caused; nothing else is covered", async () => {
    await cleanWorld();
    await pool.query("DELETE FROM app.schema_migrations WHERE id = $1", [DASHBOARDS_ID]);
    const refused = await legacyDashboard(true);
    const convertible = await legacyDashboard(false);
    let s = await migrateStatus(pool);
    const b = s.blockers.find((x) => x.subject === refused);
    const w = waiverFile([sign(b as never)]);
    // the convertible row is NOT waivable, so the unrecorded migration is not covered either
    let r = await cli(["--waive-file", w]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/WAIVED\] checkpoint-unconverted/);
    expect(r.out).toMatch(/BLOCKER\] checkpoint-unconverted cp_.*convertible-not-migrated/);
    // convert the convertible one (the migration leaves the refused one behind: still unrecorded)
    await migrateDashboards(pool, { dryRun: false });
    s = await migrateStatus(pool);
    expect(s.blockers.map((x) => x.subject).sort()).toEqual([refused, DASHBOARDS_ID].sort());
    r = await cli(["--waive-file", w]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/readyToDrop: true/);
    const ok = await migrateStatus(pool, {
      waivers: (await import("../app/store/migrations/waivers")).loadWaiverFile(w),
    });
    expect(ok.readyToDrop).toBe(true);
    expect(ok.blockers.every((x) => x.waived)).toBe(true);
    expect(ok.waiverFileSha256).toMatch(/^[0-9a-f]{64}$/);
    void convertible;
  }, 180_000);

  it("a waiver goes VOID when the row changes after sign-off (exit 2, not ready)", async () => {
    await cleanWorld();
    const refused = await legacyDashboard(true);
    const s = await migrateStatus(pool);
    const w = waiverFile([sign(s.blockers.find((x) => x.subject === refused) as never)]);
    await pool.query("UPDATE app.checkpoints SET label = 'edited after sign-off' WHERE id = $1", [
      refused,
    ]);
    const r = await cli(["--waive-file", w]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/void waiver checkpoint-archive:/);
    expect(r.out).toMatch(/readyToDrop: false/);
  }, 120_000);

  it("a waiver naming something that is not a current blocker is an error (no stale waivers)", async () => {
    await cleanWorld();
    const w = waiverFile([
      {
        kind: "checkpoint-archive",
        id: "cp_nope",
        reason: "x".repeat(25),
        signedBy: "ops",
        signedAt: "2026-10-11T00:00:00Z",
        contentSha256: "c".repeat(64),
      },
    ]);
    const r = await cli(["--waive-file", w]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/stale waiver checkpoint-archive:cp_nope/);
    expect(r.out).toMatch(/readyToDrop: false/);
  }, 120_000);

  it("a waiver for a CONVERTIBLE checkpoint is stale: only unconvertible rows are waivable", async () => {
    await cleanWorld();
    const convertible = await legacyDashboard(false);
    const digest = (await pool.query("SELECT 1")).rowCount; // keep the pool warm
    void digest;
    const { waiverContentDigest } = await import("../app/store/migrations/waivers");
    const d = await waiverContentDigest(pool, "checkpoint-archive", convertible);
    const w = waiverFile([
      {
        kind: "checkpoint-archive",
        id: convertible,
        reason: "x".repeat(25),
        signedBy: "ops",
        signedAt: "2026-10-11T00:00:00Z",
        contentSha256: d,
      },
    ]);
    const r = await cli(["--waive-file", w]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/stale waiver/);
  }, 120_000);

  it("quarantined lineages: per-lineage removal waivers clear the lineage, its unmapped version, its pointers and the unrecorded migration; a replay-acknowledged waiver does NOT substitute", async () => {
    await resetAppTables(pool);
    await seedQuarantineWorld(new LegacyWorld(pool));
    await migrateAuthoring(pool, { dryRun: false });
    await migrateDashboards(pool, { dryRun: false });
    const s = await migrateStatus(pool);
    const lineageBlockers = s.blockers.filter((b) => b.class === "authoring-lineage-quarantined");
    expect(lineageBlockers).toHaveLength(2);
    // only ONE lineage waived: still not ready
    let r = await cli(["--waive-file", waiverFile([sign(lineageBlockers[0] as never)])]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/BLOCKER\] authoring-migration-unrecorded/);
    // both waived: ready
    r = await cli(["--waive-file", waiverFile(lineageBlockers.map((b) => sign(b as never)))]);
    expect(r.out).toMatch(/readyToDrop: true/);
    expect(r.code).toBe(0);
    // the wrong KIND for the lineage is stale and covers nothing
    const wrong = { ...sign(lineageBlockers[0] as never), kind: "authoring-replay-acknowledged" };
    r = await cli(["--waive-file", waiverFile([wrong])]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/stale waiver authoring-replay-acknowledged/);
    // a lineage edited after sign-off voids its waiver
    const signed = lineageBlockers.map((b) => sign(b as never));
    await pool.query("UPDATE app.blueprint_lineages SET title = 'renamed' WHERE id = 'bp_bad'");
    r = await cli(["--waive-file", waiverFile(signed)]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/void waiver authoring-lineage-remove:bp_bad/);
  }, 180_000);

  it("replay-mismatch and unproven-authority waivers each clear exactly their subject", async () => {
    await resetAppTables(pool);
    await seedAuthorityWorld(new LegacyWorld(pool));
    await migrateAuthoring(pool, { dryRun: false });
    await migrateDashboards(pool, { dryRun: false });
    const s = await migrateStatus(pool);
    const mism = s.blockers.filter((b) => b.class === "authoring-replay-mismatch");
    expect(mism.length).toBeGreaterThan(0);
    const w = waiverFile(mism.map((b) => sign(b as never)));
    const after = await migrateStatus(pool, {
      waivers: (await import("../app/store/migrations/waivers")).loadWaiverFile(w),
    });
    expect(after.waiverErrors).toEqual([]);
    expect(
      after.blockers.filter((b) => b.class === "authoring-replay-mismatch").every((b) => b.waived)
    ).toBe(true);
    expect(
      after.blockers.filter((b) => b.class !== "authoring-replay-mismatch").every((b) => b.waived)
    ).toBe(
      s.blockers.filter((b) => b.class !== "authoring-replay-mismatch").every((b) => b.waived)
    );
  }, 180_000);
});

describe("migrate:status - the CLI", () => {
  it("refuses bad arguments (exit 2) and an unreadable or invalid waiver file", async () => {
    expect((await cli(["--nope"])).code).toBe(2);
    expect((await cli(["--waive-file"])).code).toBe(2);
    expect((await cli(["--waive-file", path.join(tmp, "missing.json")])).code).toBe(2);
    const bad = path.join(tmp, "bad.json");
    fs.writeFileSync(bad, '[{"kind":"waive-all"}]');
    const r = await cli(["--waive-file", bad]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/waiver file invalid/);
  });
});
