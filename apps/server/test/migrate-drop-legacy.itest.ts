import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Pool as PgPool, type Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { legacyFixtures } from "../app/experience/fixtures.test-support";
import type { PlanManifest } from "../app/planner/plan";
import { authoringReady } from "../app/store/authoringVersions";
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
  verifyAuthoring,
} from "../app/store/migrations/2026-10-authoring-experience";
import {
  MIGRATION_ID as DROP_ID,
  DROP_STEPS,
  type DropReport,
  type DropStep,
  MIGRATION_LOCK_KEY,
  NEW_HASH_CHECKS,
  archiveRowProblem,
  checkName,
  dropLegacy,
} from "../app/store/migrations/2026-10-drop-legacy";
import { LEGACY_ARCHIVE_DDL, SCHEMA_GENERATION_ID } from "../app/store/migrations/archive";
import { runDropCli } from "../app/store/migrations/dropCli";
import { ManifestError, verifyManifest } from "../app/store/migrations/dropExport";
import { ensureLegacyDdl } from "../app/store/migrations/legacy/ddl";
import type { LegacyPublicLayoutSchema } from "../app/store/migrations/legacy/layout";
import {
  LegacyWorld,
  seedAuthorityWorld,
  seedMainWorld,
  seedQuarantineWorld,
} from "../app/store/migrations/legacy/legacySeed.test-support";
import { inSnapshot } from "../app/store/migrations/snapshot";
import { type StatusReport, migrateStatus } from "../app/store/migrations/status";
import { runStatusCli } from "../app/store/migrations/statusCli";
import {
  type SigningWorld,
  makeSigningWorld,
  signWaiver,
} from "../app/store/migrations/waiverSigning.test-support";
import {
  type Waiver,
  loadWaiverFile,
  sha256Hex,
  sshKeygenAvailable,
  waiverSubject,
} from "../app/store/migrations/waivers";
import { assertSchemaGeneration, readDropState } from "../app/store/schemaGeneration";
import { scripts } from "../app/wiring";
import { bootstrapLoomDb, resetAppTables } from "./db";
import { apiClient, login, startTestServer } from "./server";

// 6.3 X1: the IRREVERSIBLE drop, run for real against a SCRATCH DATABASE this file creates and
// drops (never the shared `genui_loom`). `vi.hoisted` builds the database and points
// DATABASE_URL_LOOM / TEST_DATABASE_URL_LOOM at it BEFORE any app module loads, so the app's own
// pools, `test/db.ts` and the server subprocess all talk to the scratch database.
//
// Each test rebuilds the pre-drop world in it (`reset`), because the live drop destroys it.
// Every "nothing changed" claim is a FINGERPRINT of all the data and the whole schema (tables,
// columns, constraints), not a spot check.

const scratch = vi.hoisted(() => {
  const cp = process.getBuiltinModule("node:child_process");
  const here = `${process.cwd()}/test/scratchDb.cjs`; // vitest runs with cwd = apps/server
  const s = JSON.parse(
    cp.execFileSync(process.execPath, [here, "create", "x1"], { encoding: "utf8" })
  ) as {
    name: string;
    url: string;
  };
  process.env.DATABASE_URL_LOOM = s.url;
  process.env.TEST_DATABASE_URL_LOOM = s.url;
  return {
    ...s,
    drop: () => cp.execFileSync(process.execPath, [here, "drop", s.name], { encoding: "utf8" }),
  };
});

const haveSsh = sshKeygenAvailable();
if (!haveSsh)
  console.warn("[drop-legacy.itest] ssh-keygen not found: the waiver tests are SKIPPED");

let pool: Pool;
let signing: SigningWorld;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "genui-x1-"));
const OPERATOR = "ops-9";
const PGSHA = "d".repeat(64);

beforeAll(async () => {
  pool = new PgPool({ connectionString: scratch.url, max: 6 });
  await bootstrapLoomDb(pool);
  const durable = new PgContentStore(pool);
  experienceBlobs.attach(durable);
  scripts.attach(durable);
  if (haveSsh) signing = makeSigningWorld(["approver-1", "op-1"], ["approver-1", "op-1"]);
}, 120_000);
afterAll(async () => {
  fs.rmSync(tmp, { recursive: true, force: true });
  await pool?.end().catch(() => {});
  await (await import("../app/store/db")).appDb.end().catch(() => {});
  scratch.drop();
});

// ── helpers ──────────────────────────────────────────────────────────────────

/** The pre-drop schema from nothing: no archive, no CHECKs, all data gone, the legacy objects back. */
async function reset(): Promise<void> {
  await pool.query("DROP TABLE IF EXISTS app.x1_rogue");
  await pool.query("DROP TABLE IF EXISTS app.legacy_archive");
  for (const t of NEW_HASH_CHECKS)
    await pool.query(`ALTER TABLE app.${t.table} DROP CONSTRAINT IF EXISTS ${checkName(t)}`);
  await resetAppTables(pool);
  await ensureLegacyDdl(pool);
}

async function legacyCheckpoint(
  dashboardId: string,
  layout: LegacyPublicLayoutSchema,
  manifest: PlanManifest
): Promise<string> {
  const id = `cp_${dashboardId}_0`;
  await pool.query(
    `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest)
     VALUES ($1, $2, 0, 'generate', 'p', $3, $4)`,
    [
      id,
      dashboardId,
      JSON.stringify({ ...layout, blueprintId: dashboardId }),
      JSON.stringify(manifest),
    ]
  );
  await pool.query(
    "UPDATE app.dashboards SET current_checkpoint_id = $2, status = 'saved' WHERE id = $1",
    [dashboardId, id]
  );
  return id;
}
/** A legacy one-checkpoint dashboard. `refused: true` carries a literal "{{steps.zzz.output}}" argument: it stays legacy. */
async function legacyDashboard(refused: boolean): Promise<string> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("fixture gone");
  const manifest: PlanManifest = structuredClone(fx.manifest);
  if (refused) {
    const handle = fx.layout.components.find((c) => c.opaqueHandle !== undefined)?.opaqueHandle;
    const n = manifest.nodes.find((x) => x.outputHandle === handle);
    if (n === undefined) throw new Error("fixture changed");
    n.params = { ...n.params, q: "{{steps.zzz.output}}" };
  }
  const title =
    typeof fx.layout.title === "string" ? fx.layout.title : fx.layout.title.defaultMessage;
  const id = await createDashboard({ ownerId: fx.ownerId, title });
  return legacyCheckpoint(id, fx.layout, manifest);
}

/** Authoring migrated, dashboards migrated, a 6.3 boot recorded: a world the drop may proceed on. */
async function readyWorld(): Promise<void> {
  await reset();
  await seedMainWorld(new LegacyWorld(pool));
  expect((await migrateAuthoring(pool, { dryRun: false })).recorded).toBe(true);
  await legacyDashboard(false);
  expect((await migrateDashboards(pool, { dryRun: false })).failed).toBe(0);
  await assertSchemaGeneration(pool, {}); // the marker a 6.3 boot writes (precondition 5)
  const s = await status();
  expect(s.blockers).toEqual([]);
  expect(s.readyToDrop).toBe(true);
}

const status = (opts: Parameters<typeof migrateStatus>[1] = {}): Promise<StatusReport> =>
  inSnapshot(pool, (c) => migrateStatus(c, opts));

/** Everything a failed or refused run must leave untouched: all rows of all tables, and the whole schema. */
async function fingerprint(): Promise<{ data: Record<string, string>; schema: string[] }> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename"
  );
  const data: Record<string, string> = {};
  for (const { tablename } of rows) {
    const r = (
      await pool.query(
        `SELECT count(*) AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS d FROM app.${tablename} t`
      )
    ).rows[0];
    data[tablename] = `${r.n}:${r.d}`;
  }
  const cols = (
    await pool.query(
      "SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS c FROM information_schema.columns WHERE table_schema = 'app' ORDER BY 1"
    )
  ).rows.map((r) => `col ${r.c}`);
  const cons = (
    await pool.query(
      "SELECT conrelid::regclass::text || ' ' || conname || ' ' || convalidated AS c FROM pg_constraint WHERE connamespace = 'app'::regnamespace ORDER BY 1"
    )
  ).rows.map((r) => `con ${r.c}`);
  const idx = (
    await pool.query("SELECT indexname AS c FROM pg_indexes WHERE schemaname = 'app' ORDER BY 1")
  ).rows.map((r) => `idx ${r.c}`);
  return { data, schema: [...cols, ...cons, ...idx] };
}

const exists = async (rel: string): Promise<boolean> =>
  (await pool.query("SELECT to_regclass($1) AS t", [rel])).rows[0].t !== null;
const count = async (sql: string, p: unknown[] = []): Promise<number> =>
  Number((await pool.query(sql, p)).rows[0].n);

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await runDropCli(args, { DATABASE_URL_LOOM: scratch.url }, (l) => lines.push(l));
  return { code, out: lines.join("\n") };
}
const waiveArgs = (file: string, operator = OPERATOR): string[] => [
  "--waive-file",
  file,
  "--allowed-signers",
  signing.allowedSigners,
  "--operator",
  operator,
];
let exportSeq = 0;
/** `--export` into a fresh directory; the manifest path. */
async function takeExport(extra: string[] = []): Promise<{ dir: string; manifest: string }> {
  const dir = path.join(tmp, `export-${++exportSeq}`);
  const r = await cli(["--export", dir, ...extra]);
  expect(r.code, r.out).toBe(0);
  return { dir, manifest: path.join(dir, "MANIFEST.json") };
}
const liveArgs = (manifest: string, extra: string[] = []): string[] => [
  "--confirm-irreversible",
  "--export-manifest",
  manifest,
  "--pgdump-sha256",
  PGSHA,
  ...(extra.includes("--operator") ? [] : ["--operator", OPERATOR]),
  ...extra,
];
const waiverFile = (ws: unknown[]): string => {
  const f = path.join(tmp, `w${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(f, JSON.stringify(ws));
  return f;
};
type Blocker = StatusReport["blockers"][number];
const sign = (
  b: Blocker | { kind: string; id: string; contentSha256: string },
  over: Partial<Waiver> = {},
  by = "approver-1"
) => {
  const base = "waiver" in b && b.waiver !== undefined ? b.waiver : (b as Partial<Waiver>);
  const w = {
    kind: base.kind,
    id: base.id,
    contentSha256: base.contentSha256,
    reason: "the operator reviewed this subject and accepts losing it",
    signedBy: by,
    signedAt: "2026-10-11T00:00:00Z",
    ...over,
  } as Waiver;
  return signWaiver(w, signing.approvers[by] as never, signing.dir);
};
const statusWith = async (file: string): Promise<StatusReport> =>
  status({
    waivers: loadWaiverFile(file),
    signing: { allowedSigners: signing.allowedSigners, operator: OPERATOR },
  });

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - refusals before anything runs", () => {
  it("bad arguments exit 2 and never open a connection", async () => {
    const bad = async (args: string[], re: RegExp) => {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toMatch(re);
    };
    await bad(["--wat"], /unknown argument/);
    await bad(["--database-url=postgres://x"], /not accepted/);
    await bad(["--confirm-irreversible", "--dry-run"], /not both/);
    await bad(["--export", path.join(tmp, "x"), "--dry-run"], /stands alone/);
    await bad(["--pgdump-sha256", PGSHA], /belongs to --confirm-irreversible/);
    await bad(["--confirm-irreversible"], /needs --export-manifest/);
    await bad(
      ["--confirm-irreversible", "--export-manifest", "m.json", "--pgdump-sha256", PGSHA],
      /needs --operator/
    );
    await bad(
      [
        "--confirm-irreversible",
        "--export-manifest",
        "m.json",
        "--pgdump-sha256",
        "abc",
        "--operator",
        "o",
      ],
      /64 lowercase hex/
    );
    await bad(
      [
        "--confirm-irreversible",
        "--export-manifest",
        path.join(tmp, "none.json"),
        "--pgdump-sha256",
        PGSHA,
        "--operator",
        "o",
      ],
      /cannot read/
    );
  });

  it("--pgdump-file must hash to the attested sha", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const dump = path.join(tmp, "fake.dump");
    fs.writeFileSync(dump, "not really a dump");
    const r = await cli([...liveArgs(manifest), "--pgdump-file", dump]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/hashes to [0-9a-f]{64}, not the attested/);
    expect(await exists("app.blueprint_versions")).toBe(true);
  }, 180_000);
});

describe("migrate:drop-legacy - not ready: abort, nothing changed", () => {
  it("authoring never migrated: the dry run and the live run both exit 1 and change nothing", async () => {
    await reset();
    await seedMainWorld(new LegacyWorld(pool)); // legacy lineages, no migration
    await assertSchemaGeneration(pool, {});
    const { manifest } = await takeExport(); // an export is read-only and needs no readiness
    const before = await fingerprint();
    const dry = await cli([]);
    expect(dry.code).toBe(1);
    expect(dry.out).toMatch(/not ready to drop/);
    const live = await cli(liveArgs(manifest));
    expect(live.code).toBe(1);
    expect(live.out).toMatch(/not ready to drop/);
    expect(live.out).toMatch(/rolled back, nothing changed/);
    expect(await fingerprint()).toEqual(before);
    expect(await exists("app.blueprint_versions")).toBe(true);
  }, 180_000);

  it("no 6.3 boot has recorded the marker: not ready", async () => {
    await readyWorld();
    await pool.query("DELETE FROM app.schema_migrations WHERE id = $1", [SCHEMA_GENERATION_ID]);
    const before = await fingerprint();
    const r = await cli([]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(new RegExp(`${SCHEMA_GENERATION_ID} is not recorded`));
    expect(await fingerprint()).toEqual(before);
  }, 180_000);

  it("the readiness is re-checked INSIDE the transaction: a legacy pointer written after the dry run is caught", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    // The world was ready when the export was taken; a stray v_ pointer appears after.
    const lineage = (await pool.query("SELECT id FROM app.blueprint_lineages LIMIT 1")).rows[0].id;
    await pool.query("UPDATE app.blueprint_lineages SET head_version = $2 WHERE id = $1", [
      lineage,
      `v_${"0".repeat(40)}`,
    ]);
    const before = await fingerprint();
    const r = await cli(liveArgs(manifest));
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/authoring-legacy-pointer|authoring-census|not ready/);
    expect(await fingerprint()).toEqual(before);
  }, 180_000);
});

describe("migrate:drop-legacy - dry run and export", () => {
  it("a dry run on a ready world runs every step, prints the plan, and changes NOTHING", async () => {
    await readyWorld();
    const before = await fingerprint();
    const r = await cli([]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(
      /DRY RUN: everything above ran inside the transaction and was ROLLED BACK/
    );
    expect(r.out).toMatch(/DROP TABLE app\.blueprint_versions/);
    expect(r.out).toMatch(/authoring-unproven-version x\d+/);
    expect(await fingerprint()).toEqual(before);
    expect(await exists("app.legacy_archive")).toBe(false);
    expect(
      await count("SELECT count(*) AS n FROM app.schema_migrations WHERE id = $1", [DROP_ID])
    ).toBe(0);
    // an explicit --dry-run is the same thing
    expect((await cli(["--dry-run"])).code).toBe(0);
    expect(await fingerprint()).toEqual(before);
  }, 180_000);

  it("--export writes JSONL plus a manifest that verifies; the export is read-only and never overwrites", async () => {
    await readyWorld();
    const before = await fingerprint();
    const { dir, manifest } = await takeExport();
    expect(await fingerprint()).toEqual(before);
    const v = verifyManifest(manifest);
    expect(v.manifest.counts.blueprint_versions).toBe(
      await count("SELECT count(*) AS n FROM app.blueprint_versions")
    );
    expect(v.manifest.counts.checkpoints_with_legacy_columns).toBe(
      await count(
        "SELECT count(*) AS n FROM app.checkpoints WHERE public_layout IS NOT NULL OR private_manifest IS NOT NULL"
      )
    );
    expect(v.manifest.counts.blueprint_versions).toBeGreaterThan(0);
    expect(v.manifest.counts.checkpoints_with_legacy_columns).toBeGreaterThan(0);
    // every blueprint_versions row is in the JSONL, and the manifest's sha is the file's sha
    const lines = fs
      .readFileSync(path.join(dir, "blueprint_versions.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { version_hash: string });
    expect(lines.map((l) => l.version_hash).sort()).toEqual(
      (await pool.query("SELECT version_hash FROM app.blueprint_versions")).rows
        .map((r) => r.version_hash as string)
        .sort()
    );
    const f = v.manifest.files.find((x) => x.path === "blueprint_versions.jsonl");
    expect(f?.sha256).toBe(
      createHash("sha256")
        .update(fs.readFileSync(path.join(dir, "blueprint_versions.jsonl")))
        .digest("hex")
    );
    // a second export into the same (non-empty) directory is refused
    const again = await cli(["--export", dir]);
    expect(again.code).toBe(2);
    expect(again.out).toMatch(/not empty/);
  }, 180_000);

  it("a tampered, truncated or missing export file fails verification and the live run exits 2 with nothing changed", async () => {
    await readyWorld();
    const before = await fingerprint();
    for (const damage of ["tamper", "truncate", "delete", "manifest-count"] as const) {
      const { dir, manifest } = await takeExport();
      const file = path.join(dir, "blueprint_versions.jsonl");
      if (damage === "tamper")
        fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("v_", "w_"));
      if (damage === "truncate") fs.writeFileSync(file, "");
      if (damage === "delete") fs.rmSync(file);
      if (damage === "manifest-count") {
        const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
        m.counts.blueprint_versions += 1;
        fs.writeFileSync(manifest, JSON.stringify(m));
      }
      expect(() => verifyManifest(manifest), damage).toThrow(ManifestError);
      const r = await cli(liveArgs(manifest));
      expect(r.code, damage).toBe(2);
      expect(r.out).toMatch(/export manifest not acceptable/);
    }
    expect(await fingerprint()).toEqual(before);
  }, 240_000);

  it("a STALE export (a legacy row written after it) is refused inside the lock", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    await pool.query(
      `INSERT INTO app.blueprint_versions (version_hash, blueprint_id, parents, layout, providers, vocabulary_floor, meta)
       VALUES ($1, 'bp_late', '[]', '{}', '{}', '{}', '{}')`,
      [`v_${"1".repeat(40)}`]
    );
    const before = await fingerprint();
    const r = await cli(liveArgs(manifest));
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/the export is stale/);
    expect(await fingerprint()).toEqual(before);
  }, 180_000);

  it("an export from ANOTHER database is refused", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const m = JSON.parse(fs.readFileSync(manifest, "utf8"));
    m.database = "some_other_db";
    fs.writeFileSync(manifest, JSON.stringify(m));
    const before = await fingerprint();
    const r = await cli(liveArgs(manifest));
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/taken from database "some_other_db"/);
    expect(await fingerprint()).toEqual(before);
  }, 180_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - the live drop on a ready world", () => {
  it("drops the old world in ONE transaction, archives the unproven versions with correct digests, rejects v_ hashes, is idempotent, and the server boots and serves", async () => {
    await readyWorld();
    // What the archive must hold: every unproven version's original row.
    const unprovenRows = (
      await pool.query(
        `SELECT v.* FROM app.blueprint_versions v
           JOIN app.authoring_hash_map m ON m.old_hash = v.version_hash
          WHERE m.proven IS NOT TRUE ORDER BY v.version_hash`
      )
    ).rows;
    expect(unprovenRows.length).toBeGreaterThan(0); // not vacuous
    const versionsBefore = await count("SELECT count(*) AS n FROM app.blueprint_versions");
    const dashboardsBefore = await count("SELECT count(*) AS n FROM app.dashboards");
    const lineagesBefore = await count("SELECT count(*) AS n FROM app.blueprint_lineages");
    const { manifest, dir } = await takeExport();

    const r = await cli(liveArgs(manifest, ["--report", path.join(tmp, "report.json")]));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/DROPPED and committed/);
    const report = JSON.parse(fs.readFileSync(path.join(tmp, "report.json"), "utf8")) as DropReport;
    expect(report.status).toBe("dropped");

    // the objects are gone
    expect(await exists("app.blueprint_versions")).toBe(false);
    const legacyCols = await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'checkpoints' AND column_name IN ('public_layout','private_manifest')"
    );
    expect(legacyCols.rows).toEqual([]);
    // nothing else was lost
    expect(await count("SELECT count(*) AS n FROM app.dashboards")).toBe(dashboardsBefore);
    expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(lineagesBefore);
    expect(
      await count("SELECT count(*) AS n FROM app.checkpoints WHERE version_hash IS NULL")
    ).toBe(0);

    // the record: attested sha, manifest sha, row counts, the dropped objects, the readiness proof
    const rec = (
      await pool.query("SELECT report FROM app.schema_migrations WHERE id = $1", [DROP_ID])
    ).rows[0].report as DropReport;
    expect(rec.pgdumpSha256).toBe(PGSHA);
    expect(rec.exportManifestSha256).toBe(
      createHash("sha256").update(fs.readFileSync(manifest)).digest("hex")
    );
    expect(rec.rowCounts.blueprint_versions).toBe(versionsBefore);
    expect(rec.droppedObjects).toContain("app.blueprint_versions");
    expect(rec.operator).toBe(OPERATOR);
    expect(rec.readiness?.readyToDrop).toBe(true);
    expect(rec.constraints).toHaveLength(NEW_HASH_CHECKS.length);

    // archive: every unproven version, payload == the original row, digest recomputable, no waiver
    const archive = (
      await pool.query(
        "SELECT * FROM app.legacy_archive WHERE kind = 'authoring-unproven-version' ORDER BY subject_id"
      )
    ).rows;
    expect(archive.map((a) => a.subject_id)).toEqual(unprovenRows.map((u) => u.version_hash));
    for (const [i, a] of archive.entries()) {
      expect(a.waiver).toBeNull();
      expect(a.payload_sha256).toBe(sha256Hex(a.payload));
      expect(a.payload).toEqual(JSON.parse(JSON.stringify(unprovenRows[i])));
      expect(archiveRowProblem(a, undefined)).toBeUndefined();
    }
    expect(await count("SELECT count(*) AS n FROM app.legacy_archive")).toBe(unprovenRows.length);
    // ... and the export holds every row too (the forensic copy)
    expect(
      fs.readFileSync(path.join(dir, "blueprint_versions.jsonl"), "utf8").trim().split("\n")
    ).toHaveLength(versionsBefore);

    // the CHECK constraints: a v_ pointer cannot be written, in any of the 8 columns
    for (const t of NEW_HASH_CHECKS) {
      const name = checkName(t);
      const con = await pool.query(
        "SELECT convalidated FROM pg_constraint WHERE conname = $1 AND conrelid = $2::regclass",
        [name, `app.${t.table}`]
      );
      expect(con.rows[0]?.convalidated, name).toBe(true);
    }
    const lin = (await pool.query("SELECT * FROM app.blueprint_lineages LIMIT 1")).rows[0];
    for (const col of ["genesis_version", "head_version", "forked_from"]) {
      const err = await pool
        .query(`UPDATE app.blueprint_lineages SET ${col} = $2 WHERE id = $1`, [
          lin.id,
          `v_${"a".repeat(40)}`,
        ])
        .then(
          () => undefined,
          (e: { code?: string }) => e
        );
      expect(err?.code, `lineages.${col}`).toBe("23514");
    }
    await expect(
      pool.query(
        `INSERT INTO app.blueprint_lineages (id, title, owner_id, genesis_version, head_version)
         VALUES ('bp_v', 't', 'alice', $1, $1)`,
        [`v_${"b".repeat(40)}`]
      )
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        `INSERT INTO app.blueprint_operations (id, blueprint_id, seq, base_version, result_version, op, author)
         VALUES ('op_v', $1, 9999, $2, $3, '{}', 'x')`,
        [lin.id, `v_${"c".repeat(40)}`, lin.head_version]
      )
    ).rejects.toMatchObject({ code: "23514" });
    // a sha256 pointer is fine
    await pool.query("UPDATE app.blueprint_lineages SET forked_from = NULL WHERE id = $1", [
      lin.id,
    ]);

    // the boot guard and the readiness helpers see the post-drop state
    expect((await readDropState(pool)).state).toBe("post-drop");
    expect((await assertSchemaGeneration(pool, {})).dropState).toBe("post-drop");
    expect(await authoringReady(pool)).toBe(true);
    const post = await status();
    expect(post).toMatchObject({ readyToDrop: true, dropped: true });
    expect(await inSnapshot(pool, (c) => verifyAuthoring(c))).toMatchObject({
      dropped: true,
      convertedAll: true,
    });
    expect((await cli([])).out).toMatch(/already dropped/);
    expect(await runStatusCli([], { DATABASE_URL_LOOM: scratch.url }, () => {})).toBe(0);

    // idempotent: a second run (dry or live) is a no-op that changes nothing
    const settled = await fingerprint();
    for (const args of [[], liveArgs(manifest)]) {
      const again = await cli(args);
      expect(again.code, again.out).toBe(0);
      expect(again.out).toMatch(/already dropped/);
    }
    expect(await fingerprint()).toEqual(settled);

    // the server BOOTS on the post-drop database and SERVES: dashboards, authoring, new writes
    const server = await startTestServer({ offline: true });
    try {
      const alice = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));
      const mine = (
        await pool.query("SELECT id FROM app.dashboards WHERE owner_id = 'alice' ORDER BY id")
      ).rows.map((r) => r.id as string);
      expect(mine.length).toBeGreaterThan(0);
      const dashboards = await alice.json<{ dashboards: { id: string }[] }>(
        "GET",
        "/api/dashboards"
      );
      expect(dashboards.dashboards.map((d) => d.id)).toEqual(expect.arrayContaining(mine));
      expect((await alice("GET", `/api/dashboards/${mine[0]}`)).status).toBe(200);
      const list = await alice.json<{ blueprints: unknown[] }>("GET", "/api/authoring/blueprints");
      expect(Array.isArray(list.blueprints)).toBe(true);
      // writes work without the legacy columns, and a new authoring lineage satisfies the CHECKs
      const gen = await alice.json<{ dashboardId: string }>("POST", "/api/generate", {
        prompt: "sales & inventory overview",
        requestId: "x1-post-drop",
      });
      expect(gen.dashboardId).toBeTruthy();
      const created = await alice.json<{ head: { versionHash: string } }>(
        "POST",
        "/api/authoring/blueprints",
        { title: "post-drop board" }
      );
      expect(created.head.versionHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(server.logs()).not.toMatch(/REFUSING TO START/);
    } finally {
      await server.close();
    }
  }, 300_000);

  it("a fresh baseline and a dropped database have the same schema (apart from the drop's own table and CHECKs)", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    expect((await cli(liveArgs(manifest))).code).toBe(0);
    const shape = async (p: Pool) =>
      (
        await p.query(
          `SELECT table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable AS c
             FROM information_schema.columns
            WHERE table_schema = 'app' AND table_name <> 'legacy_archive' ORDER BY 1`
        )
      ).rows.map((r) => r.c as string);
    const other = JSON.parse(
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "create", "x1fresh"], {
        encoding: "utf8",
      })
    ) as { name: string; url: string };
    const { Pool: PgPool } = await import("pg");
    const fresh = new PgPool({ connectionString: other.url, max: 2 });
    try {
      await bootstrapLoomDb(fresh);
      expect(await shape(fresh)).toEqual(await shape(pool));
      expect(
        (await fresh.query("SELECT to_regclass('app.blueprint_versions') AS t")).rows[0].t
      ).toBeNull();
      expect((await readDropState(fresh)).state).toBe("fresh");
      expect((await assertSchemaGeneration(fresh, {})).dropState).toBe("fresh");
    } finally {
      await fresh.end();
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "drop", other.name]);
    }
  }, 240_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - a crash mid-way rolls EVERYTHING back", () => {
  it.skipIf(!haveSsh).each([...DROP_STEPS])(
    "a failure after the %s step leaves data AND schema exactly as they were (deletes included)",
    async (failAfter: DropStep) => {
      // A world with waived subjects, so the archive inserts, the lineage deletes and the
      // recorded-migration inserts are all in play before the failure.
      await reset();
      await seedQuarantineWorld(new LegacyWorld(pool));
      await migrateAuthoring(pool, { dryRun: false });
      await legacyDashboard(true);
      await migrateDashboards(pool, { dryRun: false });
      await pool.query(
        "INSERT INTO app.schema_migrations (id, report) VALUES ($1, '{}') ON CONFLICT DO NOTHING",
        [SCHEMA_GENERATION_ID]
      );
      const s0 = await status();
      const file = waiverFile(
        s0.blockers
          .filter((b) => b.waiver !== undefined)
          .filter(uniqueSubjects())
          .map((b) => sign(b))
      );
      expect((await statusWith(file)).readyToDrop).toBe(true);
      const before = await fingerprint();
      await expect(
        dropLegacy(pool, {
          dryRun: false,
          waivers: loadWaiverFile(file),
          signing: { allowedSigners: signing.allowedSigners, operator: OPERATOR },
          attestation: await attestation(),
          onStep: (s) => {
            if (s === failAfter) throw new Error(`simulated crash after ${s}`);
          },
        })
      ).rejects.toThrow(`simulated crash after ${failAfter}`);
      expect(await fingerprint()).toEqual(before);
      expect(await exists("app.blueprint_versions")).toBe(true);
      expect(await exists("app.legacy_archive")).toBe(false);
      // ... and the same run, un-sabotaged, succeeds (nothing was left half-done)
      const done = await dropLegacy(pool, {
        dryRun: false,
        waivers: loadWaiverFile(file),
        signing: { allowedSigners: signing.allowedSigners, operator: OPERATOR },
        attestation: await attestation(),
      });
      expect(done.status).toBe("dropped");
    },
    240_000
  );

  it("every step is exercised: DROP_STEPS names the steps the module runs", () => {
    expect([...DROP_STEPS]).toEqual([
      "locked",
      "rechecked",
      "archived",
      "deleted",
      "recorded-migrations",
      "dropped",
      "constrained",
      "recorded",
    ]);
  });
});

/** Keep one blocker per waivable subject. */
function uniqueSubjects() {
  const seen = new Set<string>();
  return (b: Blocker): boolean => {
    const k = `${b.waiver?.kind}:${b.waiver?.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  };
}
async function attestation() {
  const { manifest } = await takeExport();
  const v = verifyManifest(manifest);
  return { manifest: v.manifest, manifestSha256: v.manifestSha256, pgdumpSha256: PGSHA };
}

// ═════════════════════════════════════════════════════════════════════════════
describe.skipIf(!haveSsh)(
  "migrate:drop-legacy - waived subjects (signed, archived, then deleted)",
  () => {
    async function quarantineWorld() {
      await reset();
      const q = await seedQuarantineWorld(new LegacyWorld(pool));
      await migrateAuthoring(pool, { dryRun: false });
      const refused = await legacyDashboard(true);
      await migrateDashboards(pool, { dryRun: false });
      await pool.query(
        "INSERT INTO app.schema_migrations (id, report) VALUES ($1, '{}') ON CONFLICT DO NOTHING",
        [SCHEMA_GENERATION_ID]
      );
      const s = await status();
      const blockers = s.blockers.filter((b) => b.waiver !== undefined).filter(uniqueSubjects());
      return { q, refused, blockers };
    }

    it("archives every waived lineage and checkpoint with its signed waiver and a correct digest, THEN deletes; the boot guard accepts the archive", async () => {
      const { refused, blockers } = await quarantineWorld();
      const kinds = new Set(blockers.map((b) => b.waiver?.kind));
      expect(kinds).toEqual(new Set(["authoring-lineage-remove", "checkpoint-archive"]));
      const file = waiverFile(blockers.map((b) => sign(b)));
      // what each subject held at sign time (the archive must equal it)
      const subjects = new Map<string, unknown>();
      for (const b of blockers) {
        const sub = await waiverSubject(pool, b.waiver?.kind as never, b.waiver?.id as string);
        subjects.set(`${b.waiver?.kind}:${b.waiver?.id}`, JSON.parse(JSON.stringify(sub?.rows)));
      }
      const lineageRows = (id: string) =>
        (subjects.get(`authoring-lineage-remove:${id}`) as Record<string, unknown[]>) ?? {};
      expect(lineageRows("bp_bad").blueprint_versions?.length).toBeGreaterThan(0);
      expect(lineageRows("bp_bad").approvals?.length).toBeGreaterThan(0);

      const { manifest } = await takeExport(waiveArgs(file));
      const out = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(out.code, out.out).toBe(0);
      expect(out.out).toMatch(/waiver authoring-lineage-remove:bp_bad signed by approver-1/);

      const arch = (await pool.query("SELECT * FROM app.legacy_archive")).rows;
      for (const b of blockers) {
        const row = arch.find((a) => a.kind === b.waiver?.kind && a.subject_id === b.waiver?.id);
        expect(row, `${b.waiver?.kind}:${b.waiver?.id}`).toBeDefined();
        // payload == what was signed, digest recomputable, signature VERIFIES from the archive alone
        expect(row.payload).toEqual(subjects.get(`${b.waiver?.kind}:${b.waiver?.id}`));
        expect(row.payload_sha256).toBe(sha256Hex(row.payload));
        expect(row.waiver.contentSha256).toBe(b.waiver?.contentSha256);
        expect(row.waiver.signature).toMatch(/BEGIN SSH SIGNATURE/);
        expect(
          archiveRowProblem(row, { allowedSigners: signing.allowedSigners, operator: OPERATOR })
        ).toBeUndefined();
      }
      // a lineage waiver deleted exactly what its archive holds, children included (votes!)
      for (const id of ["bp_bad", "bp_forkbad"]) {
        expect(
          await count("SELECT count(*) AS n FROM app.blueprint_lineages WHERE id = $1", [id])
        ).toBe(0);
        expect(
          await count("SELECT count(*) AS n FROM app.approvals WHERE blueprint_id = $1", [id])
        ).toBe(0);
        expect(
          await count(
            "SELECT count(*) AS n FROM app.approval_votes WHERE approval_id IN (SELECT (a->>'id') FROM app.legacy_archive l, jsonb_array_elements(l.payload->'approvals') a WHERE l.subject_id = $1)",
            [id]
          )
        ).toBe(0);
      }
      expect(
        await count("SELECT count(*) AS n FROM app.blueprint_lineages WHERE id = 'bp_ok'")
      ).toBe(1);
      // the audit and the migrations a waiver left unrecorded
      expect(
        await count(
          "SELECT count(*) AS n FROM app.authoring_migration_audit WHERE kind = 'waiver-applied'"
        )
      ).toBe(blockers.length);
      expect(
        await count("SELECT count(*) AS n FROM app.schema_migrations WHERE id = ANY($1)", [
          [AUTHORING_ID, DASHBOARDS_ID],
        ])
      ).toBe(2);
      // the waived checkpoint stays, version-less; the boot guard now accepts it through the ARCHIVE alone
      expect(
        await count(
          "SELECT count(*) AS n FROM app.checkpoints WHERE id = $1 AND version_hash IS NULL",
          [refused]
        )
      ).toBe(1);
      const gen = await assertSchemaGeneration(pool, {}); // no waiver file at boot
      expect(gen).toMatchObject({ unconverted: 0, archived: 1, dropState: "post-drop" });
      expect(await authoringReady(pool)).toBe(true);
    }, 300_000);

    it("replay-acknowledged and authority-dropped waivers archive and delete NOTHING", async () => {
      await reset();
      await seedAuthorityWorld(new LegacyWorld(pool));
      await migrateAuthoring(pool, { dryRun: false });
      await migrateDashboards(pool, { dryRun: false });
      // bp_cu is the world's deliberately-unprovable collision: its approval, report and promotion
      // keep v_ pointers (not waivable; an operator resolves them). Resolve them here.
      for (const t of ["blueprint_promotions", "approvals", "presubmit_reports"])
        await pool.query(`DELETE FROM app.${t} WHERE blueprint_id = 'bp_cu'`);
      await pool.query(
        "INSERT INTO app.schema_migrations (id, report) VALUES ($1, '{}') ON CONFLICT DO NOTHING",
        [SCHEMA_GENERATION_ID]
      );
      const s = await status();
      const waivable = s.blockers.filter((b) => b.waiver !== undefined).filter(uniqueSubjects());
      expect(waivable.map((b) => b.waiver?.kind)).toContain("authoring-replay-acknowledged");
      const file = waiverFile(waivable.map((b) => sign(b)));
      const ready = await statusWith(file);
      expect(
        ready.blockers.filter((b) => !b.waived).map((b) => `${b.class} ${b.subject}`),
        ready.waiverErrors.join(";")
      ).toEqual([]);
      expect(ready.readyToDrop).toBe(true);
      const lineages = await count("SELECT count(*) AS n FROM app.blueprint_lineages");
      const approvals = await count("SELECT count(*) AS n FROM app.approvals");
      const { manifest } = await takeExport(waiveArgs(file));
      const out = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(out.code, out.out).toBe(0);
      expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(lineages);
      expect(await count("SELECT count(*) AS n FROM app.approvals")).toBe(approvals);
      for (const b of waivable)
        expect(
          await count(
            "SELECT count(*) AS n FROM app.legacy_archive WHERE kind = $1 AND subject_id = $2",
            [b.waiver?.kind, b.waiver?.id]
          )
        ).toBe(1);
    }, 300_000);

    it("a FORGED or UNSIGNED waiver aborts before any delete: tampered, unknown signer, operator-signed, wrong digest, stale", async () => {
      const { blockers } = await quarantineWorld();
      const lineage = blockers.filter((b) => b.waiver?.kind === "authoring-lineage-remove");
      const rest = blockers.filter((b) => b.waiver?.kind !== "authoring-lineage-remove");
      const good = [...lineage, ...rest].map((b) => sign(b));
      const { manifest } = await takeExport();
      const before = await fingerprint();
      const attempt = async (entries: unknown[], re: RegExp, label: string, op = OPERATOR) => {
        const r = await cli(liveArgs(manifest, waiveArgs(waiverFile(entries), op)));
        expect(r.code, `${label}\n${r.out}`).toBe(2);
        expect(r.out, label).toMatch(re);
        expect(await fingerprint(), label).toEqual(before);
        expect(await exists("app.legacy_archive"), label).toBe(false);
      };
      // 1. a signature over DIFFERENT bytes (the reason was edited after signing)
      const tampered = structuredClone(good);
      (tampered[0] as { waiver: { reason: string } }).waiver.reason =
        "edited after the approver signed it";
      await attempt(tampered, /signature rejected/, "tampered");
      // 2. a signature that is not one: forged
      const forged = structuredClone(good);
      (forged[0] as { signature: string }).signature =
        "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n";
      await attempt(forged, /signature rejected/, "forged");
      // 3. signed by the operator running the drop
      await attempt(
        [sign(lineage[0] as Blocker, {}, "op-1"), ...good.slice(1)],
        /also the operator/,
        "operator",
        "op-1"
      );
      // 4. a wrong content digest (the subject is not what was signed)
      await attempt(
        [
          sign({ ...(lineage[0]?.waiver as object), contentSha256: "e".repeat(64) } as never),
          ...good.slice(1),
        ],
        /void waiver/,
        "wrong digest"
      );
      // 5. a waiver for something that is no longer a blocker
      await attempt(
        [
          ...good,
          sign({ kind: "checkpoint-archive", id: "cp_nope", contentSha256: "c".repeat(64) }),
        ],
        /stale waiver/,
        "stale"
      );
      // 6. no waiver file at all: the lineages still block
      const none = await cli(liveArgs(manifest));
      expect(none.code).toBe(1);
      expect(await fingerprint()).toEqual(before);
    }, 360_000);

    it("a pre-existing legacy_archive row is relied on only if its payload digest AND embedded signature verify", async () => {
      const { refused, blockers } = await quarantineWorld();
      const ckpt = blockers.find((b) => b.waiver?.id === refused) as Blocker;
      const entry = sign(ckpt);
      const file = waiverFile([...blockers.filter((b) => b !== ckpt).map((b) => sign(b)), entry]);
      const sub = await waiverSubject(pool, "checkpoint-archive", refused);
      const payload = JSON.parse(JSON.stringify(sub?.rows));
      const seed = async (over: {
        payload?: unknown;
        payload_sha256?: string;
        signature?: string;
      }) => {
        await pool.query("DROP TABLE IF EXISTS app.legacy_archive");
        await pool.query(LEGACY_ARCHIVE_DDL);
        const p = over.payload ?? payload;
        await pool.query(
          "INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256, waiver) VALUES ('checkpoint-archive', $1, $2, $3, $4)",
          [
            refused,
            JSON.stringify(p),
            over.payload_sha256 ?? sha256Hex(p),
            JSON.stringify({ ...entry.waiver, signature: over.signature ?? entry.signature }),
          ]
        );
      };
      const { manifest } = await takeExport(waiveArgs(file));
      const attempt = async (label: string, re: RegExp) => {
        const before = await fingerprint();
        const r = await cli(liveArgs(manifest, waiveArgs(file)));
        expect(r.code, `${label}\n${r.out}`).toBe(2);
        expect(r.out, label).toMatch(re);
        expect(await fingerprint(), label).toEqual(before);
        expect(await exists("app.blueprint_versions")).toBe(true);
      };
      // a row with a FORGED embedded signature but the right payload and digest
      await seed({
        signature: "-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----\n",
      });
      await attempt("forged embedded signature", /signature rejected/);
      // a row whose payload differs from the subject (a different archive already holds this subject)
      const other = { checkpoints: [{ id: refused, label: "something else" }] };
      await seed({ payload: other });
      await attempt("different payload", /different archive row is already stored/);
      // a row whose payload does not match its own digest
      await seed({ payload_sha256: "f".repeat(64) });
      await attempt(
        "bad digest",
        /different archive row is already stored|payload_sha256 does not match/
      );
      // the same row, honestly written, is accepted
      await seed({});
      const ok = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(ok.code, ok.out).toBe(0);
    }, 360_000);

    it("a foreign key that would cascade into an UNARCHIVED table refuses the lineage delete (nothing changes)", async () => {
      const { blockers } = await quarantineWorld();
      await pool.query(
        "CREATE TABLE app.x1_rogue (id text PRIMARY KEY, lineage text REFERENCES app.blueprint_lineages(id) ON DELETE CASCADE)"
      );
      await pool.query("INSERT INTO app.x1_rogue VALUES ('r1', 'bp_bad')");
      const file = waiverFile(blockers.map((b) => sign(b)));
      const { manifest } = await takeExport(waiveArgs(file));
      const before = await fingerprint();
      const r = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/x1_rogue -> blueprint_lineages/);
      expect(await fingerprint()).toEqual(before);
    }, 240_000);
  }
);

describe("migrate:drop-legacy - one run at a time", () => {
  it("a second run while another holds the advisory lock exits 2 and changes nothing", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      const before = await fingerprint();
      const r = await cli(liveArgs(manifest));
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/another drop run holds the advisory lock/);
      expect(await fingerprint()).toEqual(before);
    } finally {
      await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      holder.release();
    }
  }, 180_000);

  it("the schema and the record must agree: a recorded drop with the legacy table back (a restored older dump) is exit 1, nothing changed", async () => {
    await readyWorld();
    await pool.query("INSERT INTO app.schema_migrations (id, report) VALUES ($1, '{}')", [DROP_ID]);
    const before = await fingerprint();
    const r = await cli([]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/schema and record disagree/);
    expect(await fingerprint()).toEqual(before);
    // the boot guard refuses the same database
    await expect(assertSchemaGeneration(pool, {})).rejects.toThrow(/disagree/);
  }, 180_000);

  it("no legacy table and no drop record (dropped by hand) refuses, and the boot guard refuses it too", async () => {
    await readyWorld();
    await pool.query("DROP TABLE app.blueprint_versions");
    const r = await cli([]);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/dropped by hand|not a pre-6.3 database/);
    await expect(assertSchemaGeneration(pool, {})).rejects.toThrow(/dropped by hand/);
  }, 180_000);
});
