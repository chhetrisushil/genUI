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
  DropOutcomeUnknownError,
  type DropReport,
  type DropStep,
  MIGRATION_LOCK_KEY,
  NEW_HASH_CHECKS,
  archiveRowProblem,
  checkName,
  dropLegacy,
} from "../app/store/migrations/2026-10-drop-legacy";
import {
  LEGACY_ARCHIVE_DDL,
  SCHEMA_GENERATION_ID,
  archiveDigestSql,
} from "../app/store/migrations/archive";
import { runAuthoringMigrationCli } from "../app/store/migrations/authoringCli";
import { runMigrationCli } from "../app/store/migrations/cli";
import { runDropCli } from "../app/store/migrations/dropCli";
import { ManifestError, exportLegacy, verifyManifest } from "../app/store/migrations/dropExport";
import { ensureLegacyDdl } from "../app/store/migrations/legacy/ddl";
import type { LegacyPublicLayoutSchema } from "../app/store/migrations/legacy/layout";
import {
  LegacyWorld,
  seedAuthorityWorld,
  seedMainWorld,
  seedQuarantineWorld,
} from "../app/store/migrations/legacy/legacySeed.test-support";
import { findPgTool, verifyPgDump } from "../app/store/migrations/pgDump";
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
  sshKeygenAvailable,
  subjectPayloadSql,
  subjectPlan,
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
/** A well-formed sha that matches no file: for the argument-parsing refusals. */
const PGSHA = "d".repeat(64);

beforeAll(async () => {
  // TimeZone UTC: the tests compare the archive/export text with `to_jsonb(...)` read through THIS pool;
  // the drop and the export pin their own session to UTC, so the two are the same text. (The cluster's
  // default zone may be anything: Asia/Kolkata on the author's machine. The timezone describe below
  // uses explicitly zoned sessions.)
  pool = new PgPool({ connectionString: scratch.url, max: 6, options: "-c TimeZone=UTC" });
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
  await pool.query("DROP TABLE IF EXISTS app.drop_state");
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

/**
 * Everything a failed or refused run must leave untouched: all rows of all tables, and the whole schema.
 * EXCEPT `app.drop_state`, the freshness-nonce table `--export` creates and writes (its one write; the
 * tests that take an export after their "before" snapshot would otherwise differ by it). The drop never
 * touches it: the nonce tests assert that explicitly.
 */
async function fingerprint(): Promise<{ data: Record<string, string>; schema: string[] }> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' AND tablename <> 'drop_state' ORDER BY tablename"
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
  return {
    data,
    schema: [...cols, ...cons, ...idx].filter((l) => !/drop_state/.test(l)),
  };
}

const exists = async (rel: string): Promise<boolean> =>
  (await pool.query("SELECT to_regclass($1) AS t", [rel])).rows[0].t !== null;
const count = async (sql: string, p: unknown[] = []): Promise<number> =>
  Number((await pool.query(sql, p)).rows[0].n);

async function cli(
  args: string[],
  hooks?: Parameters<typeof runDropCli>[3]
): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const code = await runDropCli(
    args,
    { DATABASE_URL_LOOM: scratch.url },
    (l) => lines.push(l),
    hooks
  );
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
let dumpSeq = 0;
const fileSha = (f: string): string =>
  createHash("sha256").update(fs.readFileSync(f)).digest("hex");
/** A REAL `pg_dump -Fc` of the scratch database, taken now (so: after the export the caller just took). */
function takeDump(url: string = scratch.url, extra: string[] = []): { file: string; sha: string } {
  const file = path.join(tmp, `dump-${++dumpSeq}.dump`);
  execFileSync(findPgTool("pg_dump"), ["-Fc", ...extra, "-f", file, url]);
  return { file, sha: fileSha(file) };
}
let lastDump: { file: string; sha: string } | undefined;
/**
 * The live run's arguments: a real pg_dump -Fc of the scratch database taken NOW, hashed. `extra` may
 * supply its own `--pgdump-file` (then `--pgdump-sha256` is the unmatched PGSHA unless it supplies that too).
 */
const liveArgs = (manifest: string, extra: string[] = []): string[] => {
  const own = extra.includes("--pgdump-file");
  const d = own ? undefined : takeDump();
  if (d !== undefined) lastDump = d;
  return [
    "--confirm-irreversible",
    "--export-manifest",
    manifest,
    ...(extra.includes("--pgdump-sha256") ? [] : ["--pgdump-sha256", d?.sha ?? PGSHA]),
    ...(d === undefined ? [] : ["--pgdump-file", d.file]),
    ...(extra.includes("--operator") ? [] : ["--operator", OPERATOR]),
    ...extra,
  ];
};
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
    // the dump file is REQUIRED for a live run (an attested hash alone is not a dump)
    await bad(
      ["--confirm-irreversible", "--export-manifest", "m.json", "--pgdump-sha256", PGSHA],
      /needs --export-manifest .*--pgdump-file/
    );
    await bad(
      [
        "--confirm-irreversible",
        "--export-manifest",
        "m.json",
        "--pgdump-sha256",
        PGSHA,
        "--pgdump-file",
        "x.dump",
      ],
      /needs --operator/
    );
    await bad(
      [
        "--confirm-irreversible",
        "--export-manifest",
        "m.json",
        "--pgdump-sha256",
        "abc",
        "--pgdump-file",
        "x.dump",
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
        "--pgdump-file",
        "x.dump",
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
    const r = await cli(liveArgs(manifest, ["--pgdump-file", dump]));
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
    expect(await exists("app.drop_state")).toBe(false);
    const { dir, manifest } = await takeExport();
    // read-only except ONE write: the freshness nonce row (the fingerprint excludes app.drop_state)
    expect(await fingerprint()).toEqual(before);
    expect(await count("SELECT count(*) AS n FROM app.drop_state")).toBe(1);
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
describe("migrate:drop-legacy - the archive and the export are LOSSLESS (Postgres's canonical jsonb rendering of the row, always)", () => {
  it("a big integer, a long decimal, a huge exponent and a microsecond timestamp survive into the archive and the export exactly", async () => {
    await readyWorld();
    const hash = (
      await pool.query(
        `SELECT v.version_hash FROM app.blueprint_versions v
           JOIN app.authoring_hash_map m ON m.old_hash = v.version_hash
          WHERE m.proven IS NOT TRUE ORDER BY 1 LIMIT 1`
      )
    ).rows[0].version_hash as string;
    await pool.query(
      `UPDATE app.blueprint_versions
          SET meta = '{"big": 12345678901234567891, "dec": 0.12345678901234567890123, "huge": 1e400}'::jsonb,
              created_at = '2026-10-12 10:11:12.123456+00'
        WHERE version_hash = $1`,
      [hash]
    );
    expect((await status()).readyToDrop).toBe(true);
    const src = (
      await pool.query(
        "SELECT to_jsonb(v)::text AS j FROM app.blueprint_versions v WHERE version_hash = $1",
        [hash]
      )
    ).rows[0].j as string;
    // the premise: a row read as JS values (node-pg + JSON) is NOT what is stored
    const viaJs = JSON.stringify(
      (await pool.query("SELECT * FROM app.blueprint_versions WHERE version_hash = $1", [hash]))
        .rows[0]
    );
    expect(viaJs).not.toContain("12345678901234567891");
    expect(viaJs).not.toContain("0.12345678901234567890123");
    expect(viaJs).not.toContain(".123456+");
    // ... and the source text really holds all four, exactly
    expect(src).toContain("12345678901234567891");
    expect(src).toContain("0.12345678901234567890123");
    expect(src).toContain(`1${"0".repeat(400)}`);
    expect(src).toMatch(/"created_at": "2026-10-12T\d\d:\d\d:12\.123456[+-]\d\d:\d\d"/);

    const { manifest, dir } = await takeExport();
    expect((await cli(liveArgs(manifest))).code).toBe(0);
    const a = (
      await pool.query(
        `SELECT payload::text AS ptext, payload_sha256,
                payload->'meta'->>'big' AS big, payload->'meta'->>'dec' AS dec,
                payload->'meta'->>'huge' AS huge, payload->>'created_at' AS created
           FROM app.legacy_archive WHERE kind = 'authoring-unproven-version' AND subject_id = $1`,
        [hash]
      )
    ).rows[0];
    expect(a.ptext).toBe(src);
    expect(a.big).toBe("12345678901234567891");
    expect(a.dec).toBe("0.12345678901234567890123");
    expect(a.huge).toBe(`1${"0".repeat(400)}`);
    expect(a.created).toMatch(/:12\.123456[+-]\d\d:\d\d$/);
    // the digest is documented: sha256 of the payload's text, computed by Postgres
    expect(a.payload_sha256).toBe(createHash("sha256").update(src, "utf8").digest("hex"));
    // the export holds the SAME text, verbatim (compare lines as text: never parse them)
    const lines = fs.readFileSync(path.join(dir, "blueprint_versions.jsonl"), "utf8").split("\n");
    expect(lines).toContain(src);
  }, 300_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - the export is bound to THIS database and re-proven inside the lock", () => {
  const edit = (manifest: string, f: (m: Record<string, unknown>) => void) => {
    const m = JSON.parse(fs.readFileSync(manifest, "utf8")) as Record<string, unknown>;
    f(m);
    fs.writeFileSync(manifest, JSON.stringify(m));
  };

  it("an export from another CLUSTER (system_identifier) or another INCARNATION of the database (oid) is refused", async () => {
    await readyWorld();
    const id = (
      await pool.query(
        `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS sid,
                (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid`
      )
    ).rows[0] as { sid: string; oid: string };
    const { manifest } = await takeExport();
    const m = verifyManifest(manifest).manifest;
    expect(m.systemIdentifier).toBe(id.sid);
    expect(m.databaseOid).toBe(id.oid);
    const before = await fingerprint();
    edit(manifest, (x) => {
      x.systemIdentifier = "1234567890123456789";
    });
    const a = await cli(liveArgs(manifest));
    expect(a.code, a.out).toBe(2);
    expect(a.out).toMatch(/another cluster/);
    edit(manifest, (x) => {
      x.systemIdentifier = id.sid;
      x.databaseOid = "424242";
    });
    const b = await cli(liveArgs(manifest));
    expect(b.code, b.out).toBe(2);
    expect(b.out).toMatch(/another incarnation/);
    expect(await fingerprint()).toEqual(before);
  }, 180_000);

  it("an UPDATE after the export (same row count) is caught by recomputing every export file from the live rows", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const hash = (await pool.query("SELECT version_hash FROM app.blueprint_versions LIMIT 1"))
      .rows[0].version_hash as string;
    await pool.query(
      `UPDATE app.blueprint_versions SET meta = meta || '{"touched-after-export": true}'::jsonb WHERE version_hash = $1`,
      [hash]
    );
    const before = await fingerprint();
    const r = await cli(liveArgs(manifest));
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(/the export no longer matches the live rows/);
    expect(r.out).toMatch(/blueprint_versions\.jsonl/);
    expect(await fingerprint()).toEqual(before);
    expect(await exists("app.legacy_archive")).toBe(false);
    // a fresh export of the SAME database is accepted again (the check is not over-strict)
    const again = await takeExport();
    expect((await cli(liveArgs(again.manifest))).code).toBe(0);
  }, 240_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - the pg_dump is VERIFIED (pg_restore), not just attested", () => {
  const attempt = async (manifest: string, dump: { file: string; sha: string }, re: RegExp) => {
    const before = await fingerprint();
    const r = await cli(
      liveArgs(manifest, ["--pgdump-file", dump.file, "--pgdump-sha256", dump.sha])
    );
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(re);
    expect(await fingerprint()).toEqual(before);
    expect(await exists("app.blueprint_versions")).toBe(true);
  };

  it("refuses an empty file (even with the empty-file sha256), a plain-SQL dump, another database's dump, and a dump without the table's data", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    // 1. a 0-byte file attested by its own (e3b0c442...) sha
    const empty = path.join(tmp, "empty.dump");
    fs.writeFileSync(empty, "");
    expect(fileSha(empty)).toMatch(/^e3b0c442/);
    await attempt(manifest, { file: empty, sha: fileSha(empty) }, /is empty \(0 bytes\)/);
    // 2. plain SQL (pg_dump -Fp): not inspectable, so custom format is required and the operator is told
    const plain = path.join(tmp, "plain.sql");
    execFileSync(findPgTool("pg_dump"), ["-Fp", "-f", plain, scratch.url]);
    await attempt(manifest, { file: plain, sha: fileSha(plain) }, /custom-format.*pg_dump -Fc/);
    // 3. a dump of ANOTHER database
    const other = JSON.parse(
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "create", "x1dump"], {
        encoding: "utf8",
      })
    ) as { name: string; url: string };
    try {
      const op = new PgPool({ connectionString: other.url, max: 1 });
      await op.query("CREATE SCHEMA app; CREATE TABLE app.blueprint_versions (a int)");
      await op.end();
      const foreign = takeDump(other.url);
      await attempt(manifest, foreign, new RegExp(`dump is of database "${other.name}"`));
    } finally {
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "drop", other.name]);
    }
    // 4. no `TABLE DATA app blueprint_versions` entry (schema only / the table's data excluded)
    const fresh = await takeExport();
    const schemaOnly = takeDump(scratch.url, ["--schema-only"]);
    await attempt(fresh.manifest, schemaOnly, /no `TABLE DATA app blueprint_versions` entry/);
    const noData = takeDump(scratch.url, ["--exclude-table-data=app.blueprint_versions"]);
    await attempt(fresh.manifest, noData, /no `TABLE DATA app blueprint_versions` entry/);
    // ... and a REAL dump taken after the export is accepted
    const ok = await cli(liveArgs(fresh.manifest));
    expect(ok.code, ok.out).toBe(0);
    expect(
      JSON.parse(
        JSON.stringify(
          (await pool.query("SELECT report FROM app.schema_migrations WHERE id = $1", [DROP_ID]))
            .rows[0].report
        )
      ).pgdump.dbname
    ).toBe(scratch.name);
  }, 300_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - the dump's freshness is a NONCE (timezone-free), not a clock", () => {
  const refuse = async (
    manifest: string,
    dump: { file: string; sha: string },
    re: RegExp,
    code = 2
  ) => {
    const before = await fingerprint();
    const r = await cli(
      liveArgs(manifest, ["--pgdump-file", dump.file, "--pgdump-sha256", dump.sha])
    );
    expect(r.code, r.out).toBe(code);
    expect(r.out).toMatch(re);
    expect(await fingerprint()).toEqual(before);
    expect(await exists("app.blueprint_versions")).toBe(true);
  };
  const nonceOf = (manifest: string): string => verifyManifest(manifest).manifest.nonce;

  it("--export commits ONE nonce row (and binds it to the manifest's sha256); the manifest records it", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const nonce = nonceOf(manifest);
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    const rows = (await pool.query("SELECT nonce, manifest_sha256 FROM app.drop_state")).rows;
    expect(rows).toEqual([{ nonce, manifest_sha256: fileSha(manifest) }]);
    // a second export is a second, different nonce
    const again = await takeExport();
    expect(nonceOf(again.manifest)).not.toBe(nonce);
    expect(await count("SELECT count(*) AS n FROM app.drop_state")).toBe(2);
  }, 180_000);

  it("a dump taken AFTER the export is accepted; the nonce is in the report", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const nonce = nonceOf(manifest);
    const r = await cli(liveArgs(manifest));
    expect(r.code, r.out).toBe(0);
    const rep = (
      await pool.query("SELECT report FROM app.schema_migrations WHERE id = $1", [DROP_ID])
    ).rows[0].report as { pgdump: { nonce: string } };
    expect(rep.pgdump.nonce).toBe(nonce);
    // kept as an audit row
    expect(await count("SELECT count(*) AS n FROM app.drop_state WHERE nonce = $1", [nonce])).toBe(
      1
    );
  }, 180_000);

  it("a dump taken WHILE --export runs (nonce committed, manifest not yet bound) is refused", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const nonce = nonceOf(manifest);
    // Reproduce the window: the nonce row exists but the manifest sha is not bound yet.
    await pool.query("UPDATE app.drop_state SET manifest_sha256 = NULL WHERE nonce = $1", [nonce]);
    const mid = takeDump();
    await pool.query("UPDATE app.drop_state SET manifest_sha256 = $2 WHERE nonce = $1", [
      nonce,
      fileSha(manifest),
    ]);
    await refuse(manifest, { file: mid.file, sha: mid.sha }, /not yet bound to its manifest/);
  }, 180_000);

  it("a dump taken BEFORE the export (no nonce) is refused - with no drop_state table yet, and with an older export's nonce only", async () => {
    await readyWorld();
    const early = takeDump(); // before any export: app.drop_state does not exist in it
    const first = await takeExport();
    await refuse(
      first.manifest,
      { file: early.file, sha: early.sha },
      /does not hold this export's freshness nonce/
    );
    // now the table exists: a dump holding only the OLDER export's nonce is refused for the newer one
    const older = takeDump();
    const second = await takeExport();
    await refuse(
      second.manifest,
      { file: older.file, sha: older.sha },
      /does not hold this export's freshness nonce/
    );
    // ... while a dump taken after the second export is accepted
    expect((await cli(liveArgs(second.manifest))).code).toBe(0);
  }, 240_000);

  it("a dump from ANOTHER database's export (wrong nonce) is refused", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const other = JSON.parse(
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "create", "x1nonce"], {
        encoding: "utf8",
      })
    ) as { name: string; url: string };
    try {
      const op = new PgPool({ connectionString: other.url, max: 1 });
      await op.query("CREATE SCHEMA app; CREATE TABLE app.blueprint_versions (a int)");
      await op.query(
        "CREATE TABLE app.drop_state (nonce text PRIMARY KEY, exported_at timestamptz NOT NULL DEFAULT now(), manifest_sha256 text)"
      );
      await op.query("INSERT INTO app.drop_state (nonce) VALUES ($1)", ["f".repeat(64)]);
      await op.end();
      const foreign = takeDump(other.url);
      // wrong database AND wrong nonce: both are named
      await refuse(manifest, foreign, /does not hold this export's freshness nonce/);
    } finally {
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "drop", other.name]);
    }
  }, 240_000);

  it("a nonce row deleted (or re-bound) between the dump and the live run is refused INSIDE the lock", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const nonce = nonceOf(manifest);
    const dump = takeDump(); // holds the nonce
    await pool.query("DELETE FROM app.drop_state WHERE nonce = $1", [nonce]);
    await refuse(manifest, dump, /no longer in app\.drop_state/);
    // present again but bound to another manifest
    await pool.query("INSERT INTO app.drop_state (nonce, manifest_sha256) VALUES ($1, $2)", [
      nonce,
      "e".repeat(64),
    ]);
    await refuse(manifest, dump, /names a different manifest/);
    // table gone altogether
    await pool.query("DROP TABLE app.drop_state");
    await refuse(manifest, dump, /app\.drop_state does not exist/);
  }, 240_000);

  it("is timezone-free: pg_restore under UTC-11, UTC and UTC+14 reads the dump the same, and a live run under UTC+14 is accepted", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const nonce = nonceOf(manifest);
    const dump = takeDump();
    const saved = process.env.TZ;
    try {
      for (const tz of ["Pacific/Pago_Pago", "UTC", "Pacific/Kiritimati"]) {
        process.env.TZ = tz;
        const header = execFileSync(findPgTool("pg_restore"), ["-l", dump.file], {
          encoding: "utf8",
          env: process.env,
        });
        expect(header, tz).toMatch(/Archive created at/); // the zone-dependent field exists, and is ignored
        const f = verifyPgDump(dump.file, {
          database: scratch.name,
          nonce,
          manifestSha256: fileSha(manifest),
        });
        expect(f, tz).toEqual({ dbname: scratch.name, nonce });
      }
      process.env.TZ = "Pacific/Kiritimati";
      const r = await cli(
        liveArgs(manifest, ["--pgdump-file", dump.file, "--pgdump-sha256", dump.sha])
      );
      expect(r.code, r.out).toBe(0);
    } finally {
      if (saved === undefined) {
        // biome-ignore lint/performance/noDelete: assigning undefined would set the string "undefined"
        delete process.env.TZ;
      } else process.env.TZ = saved;
    }
  }, 240_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - the session timezone cannot change the archive or the export text", () => {
  it("an export taken in a UTC+14 session is byte-identical to one taken in a UTC-11 session, and holds no offset but +00:00", async () => {
    await readyWorld();
    const nonce = "a".repeat(64);
    const exportIn = async (tz: string, dir: string) => {
      const c = await pool.connect();
      try {
        await c.query(`SET TIME ZONE '${tz}'`);
        // the premise: THIS session really renders another zone
        const probe = (await c.query("SELECT to_jsonb(now())::text AS t")).rows[0].t as string;
        expect(probe, tz).not.toMatch(/\+00:00"$/);
        await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        try {
          return await exportLegacy(c, dir, { nonce });
        } finally {
          await c.query("ROLLBACK");
        }
      } finally {
        await c.query("RESET TIME ZONE"); // the client goes back to the pool: do not leak the zone
        c.release();
      }
    };
    const a = await exportIn("Pacific/Kiritimati", path.join(tmp, "tz-a"));
    const b = await exportIn("Pacific/Pago_Pago", path.join(tmp, "tz-b"));
    const strip = (m: typeof a) => m.files.map((f) => `${f.path}:${f.rows}:${f.bytes}:${f.sha256}`);
    expect(strip(a)).toEqual(strip(b));
    const text = fs.readFileSync(path.join(tmp, "tz-a", "blueprint_versions.jsonl"), "utf8");
    expect(text).toMatch(/"created_at": "[^"]+\+00:00"/);
    expect(text).not.toMatch(/\+14:00|-11:00/);
  }, 240_000);

  it("a drop run on a connection whose TimeZone is UTC+14 archives timestamptz as +00:00 (and re-proves the export in UTC)", async () => {
    await readyWorld();
    const att = await attestation();
    const tzPool = new PgPool({
      connectionString: scratch.url,
      max: 2,
      options: "-c TimeZone=Pacific/Kiritimati",
    });
    try {
      expect(
        (await tzPool.query("SELECT to_jsonb(now())::text AS t")).rows[0].t as string
      ).not.toMatch(/\+00:00"$/);
      const rep = await dropLegacy(tzPool, { dryRun: false, attestation: att, operator: OPERATOR });
      expect(rep.status).toBe("dropped");
    } finally {
      await tzPool.end();
    }
    const n = await count("SELECT count(*) AS n FROM app.legacy_archive");
    expect(n).toBeGreaterThan(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM app.legacy_archive WHERE payload::text LIKE '%+14:00%'"
      )
    ).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM app.legacy_archive WHERE payload->>'created_at' ~ '\\+00:00$'"
      )
    ).toBeGreaterThan(0);
  }, 240_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - archive locking, outcome-unknown COMMIT, and the new CHECKs", () => {
  it("app.legacy_archive is locked ACCESS EXCLUSIVE with the other tables (even when it already existed)", async () => {
    await readyWorld();
    await pool.query(LEGACY_ARCHIVE_DDL); // committed, visible to the observer below
    let held = -1;
    const r = await dropLegacy(pool, {
      dryRun: true,
      onStep: async (step) => {
        if (step !== "archived") return;
        held = Number(
          (
            await pool.query(
              `SELECT count(*) AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
                WHERE c.relname = 'legacy_archive' AND c.relnamespace = 'app'::regnamespace
                  AND l.mode = 'AccessExclusiveLock' AND l.granted`
            )
          ).rows[0].n
        );
      },
    });
    expect(r.status).toBe("would-drop");
    expect(held).toBe(1);
  }, 180_000);

  it("a connection lost during COMMIT is reported as OUTCOME UNKNOWN (re-run migrate:status), never as rolled back", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    const args = liveArgs(manifest);
    const before = await fingerprint();
    const killTheDrop = async (step: DropStep) => {
      if (step !== "recorded") return; // the last step: the next statement the drop sends is COMMIT
      const key = String(MIGRATION_LOCK_KEY);
      const pids = (
        await pool.query(
          `SELECT l.pid FROM pg_locks l
            WHERE l.locktype = 'advisory' AND l.granted AND l.pid <> pg_backend_pid()
              AND l.classid::bigint = ($1::bigint >> 32) AND l.objid::bigint = ($1::bigint & 4294967295)`,
          [key]
        )
      ).rows.map((x) => x.pid as number);
      expect(pids).toHaveLength(1);
      await pool.query("SELECT pg_terminate_backend($1)", [pids[0]]);
      // wait for the CONDITION (the backend is gone), not a fixed delay
      for (let i = 0; i < 500; i++) {
        const left = await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [pids[0]]);
        if (left.rowCount === 0) break;
        await new Promise((res) => setTimeout(res, 10));
      }
    };
    const r = await cli(args, { onStep: killTheDrop });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/outcome unknown: re-run migrate:status/);
    expect(r.out).not.toMatch(/rolled back, nothing changed|run aborted and rolled back/);
    // the backend died before COMMIT was processed, so the database is exactly as it was
    expect(await fingerprint()).toEqual(before);
    expect(await exists("app.blueprint_versions")).toBe(true);
  }, 240_000);

  it("the CHECKs cover authoring_versions.version_hash, authoring_versions.parents and authoring_report_map.new_version, and leave the retired old_* columns alone", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    expect((await cli(liveArgs(manifest))).code).toBe(0);
    const good = `sha256:${"a".repeat(64)}`;
    const inTx = async (sql: string, params: unknown[] = []): Promise<string | undefined> => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(sql, params);
        return undefined;
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await c.query("ROLLBACK");
        c.release();
      }
    };
    const v = (await pool.query("SELECT version_hash FROM app.authoring_versions LIMIT 1")).rows[0]
      .version_hash as string;
    // authoring_versions.version_hash
    expect(
      await inTx("UPDATE app.authoring_versions SET version_hash = $2 WHERE version_hash = $1", [
        v,
        `v_${"a".repeat(40)}`,
      ])
    ).toBe("23514");
    // authoring_versions.parents: an array of sha256 addresses and nothing else
    const setParents = (j: string) =>
      inTx("UPDATE app.authoring_versions SET parents = $2::jsonb WHERE version_hash = $1", [v, j]);
    expect(await setParents(JSON.stringify([`v_${"a".repeat(40)}`]))).toBe("23514");
    expect(await setParents(JSON.stringify([good, `v_${"a".repeat(40)}`]))).toBe("23514");
    expect(await setParents(JSON.stringify([1]))).toBe("23514");
    expect(await setParents(JSON.stringify([null]))).toBe("23514");
    expect(await setParents(JSON.stringify([[good]]))).toBe("23514");
    expect(await setParents(JSON.stringify(good))).toBe("23514"); // a string, not an array
    expect(await setParents("{}")).toBe("23514");
    expect(await setParents("[]")).toBeUndefined(); // a genesis version
    expect(await setParents(JSON.stringify([good, `sha256:${"b".repeat(64)}`]))).toBeUndefined();
    // authoring_report_map.new_version (checked) vs old_version / old_report (the retired addresses: unchecked)
    const ins = (oldVersion: string, newVersion: string) =>
      inTx(
        `INSERT INTO app.authoring_report_map (old_report, new_report, old_version, new_version, migration_id)
         VALUES ('r_old', 'r_new', $1, $2, 'm')`,
        [oldVersion, newVersion]
      );
    expect(await ins(`v_${"c".repeat(40)}`, `v_${"d".repeat(40)}`)).toBe("23514");
    expect(await ins(`v_${"c".repeat(40)}`, good)).toBeUndefined();
    const named = (
      await pool.query(
        `SELECT conrelid::regclass::text || '.' || conname AS c FROM pg_constraint
          WHERE connamespace = 'app'::regnamespace AND conname LIKE 'chk\\_%\\_new\\_hash' AND convalidated`
      )
    ).rows.map((r) => r.c as string);
    expect(named).toHaveLength(NEW_HASH_CHECKS.length);
    expect(named.some((n) => /old_/.test(n))).toBe(false);
  }, 240_000);
});

// ═════════════════════════════════════════════════════════════════════════════
describe("migrate:drop-legacy - the live drop on a ready world", () => {
  it("drops the old world in ONE transaction, archives the unproven versions with correct digests, rejects v_ hashes, is idempotent, and the server boots and serves", async () => {
    await readyWorld();
    // What the archive must hold: every unproven version's original row.
    // ... as Postgres renders it (to_jsonb text + the archive digest), BEFORE the table is dropped.
    const unprovenRows = (
      await pool.query(
        `SELECT v.version_hash, to_jsonb(v)::text AS j,
                encode(sha256(convert_to(to_jsonb(v)::text, 'UTF8')), 'hex') AS d
           FROM app.blueprint_versions v
           JOIN app.authoring_hash_map m ON m.old_hash = v.version_hash
          WHERE m.proven IS NOT TRUE ORDER BY v.version_hash`
      )
    ).rows as { version_hash: string; j: string; d: string }[];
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
    expect(rec.pgdumpSha256).toBe(lastDump?.sha);
    expect(rec.pgdump?.dbname).toBe(scratch.name);
    // who ran it: the database roles and the OS user
    expect(rec.runAs).toMatchObject({
      currentUser: expect.any(String),
      sessionUser: expect.any(String),
    });
    expect(rec.runAs?.osUser.length).toBeGreaterThan(0);
    expect(rec.runAs?.currentUser).toBe((await pool.query("SELECT current_user AS u")).rows[0].u);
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
        `SELECT *, payload::text AS ptext, ${archiveDigestSql("payload")} = payload_sha256 AS digest_ok
           FROM app.legacy_archive WHERE kind = 'authoring-unproven-version' ORDER BY subject_id`
      )
    ).rows;
    expect(archive.map((a) => a.subject_id)).toEqual(unprovenRows.map((u) => u.version_hash));
    for (const [i, a] of archive.entries()) {
      expect(a.waiver).toBeNull();
      // canonical rendering: the archived text IS to_jsonb(source) as Postgres rendered it, and the digest is
      // the documented one (sha256 of that text), not a JS re-serialisation
      expect(a.ptext).toBe(unprovenRows[i]?.j);
      expect(a.payload_sha256).toBe(unprovenRows[i]?.d);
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
    // the conversion CLIs have nothing left to convert and say so, instead of dying on a missing column
    const env = { DATABASE_URL_LOOM: scratch.url };
    for (const [name, run, args] of [
      ["migrate:dashboards --dry-run", runMigrationCli, ["--dry-run"]],
      ["migrate:dashboards --verify", runMigrationCli, ["--verify"]],
      ["migrate:dashboards --confirm-live", runMigrationCli, ["--confirm-live"]],
      ["migrate:authoring (default)", runAuthoringMigrationCli, []],
      ["migrate:authoring --verify", runAuthoringMigrationCli, ["--verify"]],
      ["migrate:authoring --confirm-live", runAuthoringMigrationCli, ["--confirm-live"]],
    ] as const) {
      const lines: string[] = [];
      const code = await run([...args], env, (l: string) => lines.push(l));
      expect(code, `${name}: ${lines.join("\n")}`).toBe(0);
      expect(lines.join("\n"), name).toMatch(/the legacy model is already dropped/);
    }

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

  it("a fresh baseline and a dropped database have the SAME full schema (tables, columns, defaults, indexes, constraints): pg_dump -s, normalised", async () => {
    await readyWorld();
    const { manifest } = await takeExport();
    expect((await cli(liveArgs(manifest))).code).toBe(0);
    // DECISION: the fresh baseline does NOT create app.drop_state either (see below). It does NOT create app.legacy_archive. It exists to hold what the drop
    // removes; a database that never had the legacy world has nothing to archive, and creating it
    // there would make `migrate:status` (which must create no table) and the boot guard's "the archive
    // table only exists once X1 created it" lie. So that one table is excluded from the comparison and
    // checked on its own: the dropped database's copy is exactly LEGACY_ARCHIVE_DDL's.
    const schema = (url: string): string =>
      execFileSync(
        findPgTool("pg_dump"),
        [
          "-s",
          "--no-owner",
          "--no-privileges",
          "--exclude-table=app.legacy_archive",
          "--exclude-table=app.drop_state",
          url,
        ],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }
      )
        .split("\n")
        // comments (version banner), blank lines, psql meta-commands (\restrict tokens are random per dump)
        // and session SETs are not schema
        .filter(
          (l) =>
            l.trim() !== "" &&
            !l.startsWith("--") &&
            !l.startsWith("\\") &&
            !/^SET /.test(l) &&
            !l.startsWith("SELECT pg_catalog.set_config")
        )
        .join("\n");
    const other = JSON.parse(
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "create", "x1fresh"], {
        encoding: "utf8",
      })
    ) as { name: string; url: string };
    const fresh = new PgPool({ connectionString: other.url, max: 2 });
    try {
      await bootstrapLoomDb(fresh);
      const dropped = schema(scratch.url);
      const baseline = schema(other.url);
      expect(dropped.length).toBeGreaterThan(5000); // not vacuous: the whole app schema
      expect(dropped).toContain("chk_authoring_versions_parents_new_hash");
      expect(baseline).toBe(dropped);
      expect(
        (await fresh.query("SELECT to_regclass('app.blueprint_versions') AS t")).rows[0].t
      ).toBeNull();
      expect(
        (await fresh.query("SELECT to_regclass('app.legacy_archive') AS t")).rows[0].t
      ).toBeNull();
      expect((await fresh.query("SELECT to_regclass('app.drop_state') AS t")).rows[0].t).toBeNull();
      expect((await readDropState(fresh)).state).toBe("fresh");
      expect((await assertSchemaGeneration(fresh, {})).dropState).toBe("fresh");
      // every CHECK is there AND validated on the fresh baseline too
      const checks = await fresh.query(
        "SELECT conname FROM pg_constraint WHERE connamespace = 'app'::regnamespace AND conname LIKE 'chk\\_%\\_new\\_hash' AND convalidated ORDER BY 1"
      );
      expect(checks.rows.map((r) => r.conname as string)).toEqual(
        NEW_HASH_CHECKS.map((t) => checkName(t)).sort()
      );
      // migrate:status on a baseline reports it, instead of dying on a column that never existed
      const lines: string[] = [];
      expect(await runStatusCli([], { DATABASE_URL_LOOM: other.url }, (l) => lines.push(l))).toBe(
        0
      );
      expect(lines.join("\n")).toMatch(/fresh baseline/);
      expect(lines.join("\n")).toMatch(/readyToDrop: true/);
      // ... and so do the conversion CLIs
      for (const run of [runMigrationCli, runAuthoringMigrationCli]) {
        const out: string[] = [];
        expect(
          await run(["--dry-run"], { DATABASE_URL_LOOM: other.url }, (l: string) => out.push(l))
        ).toBe(0);
        expect(out.join("\n")).toMatch(/never had the legacy model/);
      }
    } finally {
      await fresh.end();
      execFileSync(process.execPath, [`${process.cwd()}/test/scratchDb.cjs`, "drop", other.name]);
    }
    // `app.drop_state` (the export's freshness nonce) is the same story: only `--export` creates it, so
    // the fresh baseline has none, and the dropped database's copy is exactly DROP_STATE_DDL's.
    const dsCols = (
      await pool.query(
        `SELECT column_name || ' ' || data_type || ' ' || is_nullable AS c FROM information_schema.columns
          WHERE table_schema = 'app' AND table_name = 'drop_state' ORDER BY ordinal_position`
      )
    ).rows.map((r) => r.c as string);
    expect(dsCols).toEqual([
      "nonce text NO",
      "exported_at timestamp with time zone NO",
      "manifest_sha256 text YES",
    ]);
    // the one table the comparison skipped: the dropped database's copy is the contract's DDL
    const cols = (
      await pool.query(
        `SELECT column_name || ' ' || data_type || ' ' || is_nullable AS c FROM information_schema.columns
          WHERE table_schema = 'app' AND table_name = 'legacy_archive' ORDER BY ordinal_position`
      )
    ).rows.map((r) => r.c as string);
    expect(cols).toEqual([
      "kind text NO",
      "subject_id text NO",
      "payload jsonb NO",
      "payload_sha256 text NO",
      "waiver jsonb YES",
      "archived_at timestamp with time zone NO",
    ]);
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
          attestation: await attestation(file),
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
        attestation: await attestation(file),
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
      "verified-archive",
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
async function attestation(waiveFile?: string) {
  const { manifest } = await takeExport(waiveFile === undefined ? [] : waiveArgs(waiveFile));
  const v = verifyManifest(manifest);
  const d = takeDump();
  return {
    manifest: v.manifest,
    manifestSha256: v.manifestSha256,
    pgdumpSha256: d.sha,
    pgdumpFile: d.file,
  };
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
      // what each subject held at sign time, as Postgres renders it (to_jsonb of the very same queries): the
      // archive must equal it byte for byte, updated_at and all
      const subjects = new Map<string, string>();
      const subjectRows = new Map<string, Record<string, unknown[]>>();
      for (const b of blockers) {
        const plan = await subjectPlan(pool, b.waiver?.kind as never, b.waiver?.id as string);
        if (plan === undefined) throw new Error("subject gone");
        subjects.set(
          `${b.waiver?.kind}:${b.waiver?.id}`,
          (await pool.query(`SELECT (${subjectPayloadSql(plan)})::text AS j`, plan.params)).rows[0]
            .j
        );
        const sub = await waiverSubject(pool, plan.kind, plan.id);
        subjectRows.set(`${plan.kind}:${plan.id}`, JSON.parse(JSON.stringify(sub?.rows)));
      }
      const lineageRows = (id: string) =>
        subjectRows.get(`authoring-lineage-remove:${id}`) ?? ({} as Record<string, unknown[]>);
      expect(lineageRows("bp_bad").blueprint_versions?.length).toBeGreaterThan(0);
      expect(lineageRows("bp_bad").approvals?.length).toBeGreaterThan(0);

      const { manifest } = await takeExport(waiveArgs(file));
      const out = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(out.code, out.out).toBe(0);
      expect(out.out).toMatch(/waiver authoring-lineage-remove:bp_bad signed by approver-1/);

      const arch = (
        await pool.query(
          `SELECT *, payload::text AS ptext, ${archiveDigestSql("payload")} = payload_sha256 AS digest_ok
             FROM app.legacy_archive`
        )
      ).rows;
      for (const b of blockers) {
        const row = arch.find((a) => a.kind === b.waiver?.kind && a.subject_id === b.waiver?.id);
        expect(row, `${b.waiver?.kind}:${b.waiver?.id}`).toBeDefined();
        // payload == what was signed, digest recomputable, signature VERIFIES from the archive alone
        expect(row.ptext).toBe(subjects.get(`${b.waiver?.kind}:${b.waiver?.id}`));
        expect(row.digest_ok).toBe(true);
        // FULL rows: the volatile updated_at the signed digest ignores is archived too
        if (b.waiver?.kind === "authoring-lineage-remove")
          expect(row.payload.blueprint_lineages[0].updated_at).toEqual(expect.any(String));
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

    it("an authority-dropped waiver (queries keyed on the NEW hash only) is exported, archived as the canonical jsonb rendering, and changes nothing else", async () => {
      await reset();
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
      // bp_cu's rows keep v_ pointers (the world's deliberately-unprovable collision, not waivable):
      // re-point them at the twin's new hash, which is exactly the authority the waiver drops
      for (const t of ["approvals", "blueprint_promotions", "presubmit_reports"])
        await pool.query(
          `UPDATE app.${t} SET version_hash = $1 WHERE blueprint_id = 'bp_cu' AND version_hash ~ '^v_'`,
          [twinNew]
        );
      await pool.query(
        "INSERT INTO app.schema_migrations (id, report) VALUES ($1, '{}') ON CONFLICT DO NOTHING",
        [SCHEMA_GENERATION_ID]
      );
      const s = await status();
      const authority = s.blockers.find((b) => b.waiver?.kind === "authoring-authority-dropped");
      expect(authority?.waiver?.id).toBe(twin);
      // every other waivable blocker, too, so the world becomes ready
      const file = waiverFile(
        s.blockers
          .filter((b) => b.waiver !== undefined)
          .filter(uniqueSubjects())
          .map((b) => sign(b))
      );
      const ready = await statusWith(file);
      expect(
        ready.blockers.filter((b) => !b.waived).map((b) => `${b.class} ${b.subject}`),
        ready.waiverErrors.join(";")
      ).toEqual([]);
      const plan = await subjectPlan(pool, "authoring-authority-dropped", twin);
      if (plan === undefined) throw new Error("subject gone");
      const expected = (
        await pool.query(`SELECT (${subjectPayloadSql(plan)})::text AS j`, plan.params)
      ).rows[0].j as string;
      expect(expected).toContain("promo_forged");
      const approvals = await count("SELECT count(*) AS n FROM app.approvals");
      const { manifest, dir } = await takeExport(waiveArgs(file));
      const waivedFile = fs
        .readdirSync(path.join(dir, "waived"))
        .find((f) => f.startsWith("authoring-authority-dropped__"));
      expect(waivedFile).toBeDefined();
      expect(
        fs
          .readFileSync(path.join(dir, "waived", waivedFile as string), "utf8")
          .trim()
          .split("\n").length
      ).toBeGreaterThan(1);
      const out = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(out.code, out.out).toBe(0);
      const row = (
        await pool.query(
          "SELECT payload::text AS p FROM app.legacy_archive WHERE kind = 'authoring-authority-dropped' AND subject_id = $1",
          [twin]
        )
      ).rows[0];
      expect(row.p).toBe(expected);
      expect(await count("SELECT count(*) AS n FROM app.approvals")).toBe(approvals);
    }, 300_000);

    it("the export's waived subjects must equal this run's waivers: an export taken WITHOUT the waivers (or with others) is refused", async () => {
      const { blockers } = await quarantineWorld();
      const file = waiverFile(blockers.map((b) => sign(b)));
      const { manifest } = await takeExport(); // no --waive-file: nothing waived is in it
      const before = await fingerprint();
      const r = await cli(liveArgs(manifest, waiveArgs(file)));
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(/the export's waived subjects \[\] are not this run's waivers/);
      expect(await fingerprint()).toEqual(before);
      expect(await exists("app.legacy_archive")).toBe(false);
      // the same waivers, exported WITH them: accepted
      const ok = await takeExport(waiveArgs(file));
      expect((await cli(liveArgs(ok.manifest, waiveArgs(file)))).code).toBe(0);
    }, 300_000);

    it("an archive row altered AFTER it was written is caught by the pre-DROP check (payload vs to_jsonb(source)), and nothing is dropped", async () => {
      const { blockers } = await quarantineWorld();
      const file = waiverFile(blockers.map((b) => sign(b)));
      const { manifest } = await takeExport(waiveArgs(file));
      // A trigger on a table the drop writes AFTER the archive step rewrites a stored payload AND its digest
      // consistently, so only the equality-with-the-source check can see it.
      await pool.query(`
        CREATE OR REPLACE FUNCTION app.x1_tamper() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          UPDATE app.legacy_archive
             SET payload = '{"checkpoints": []}'::jsonb,
                 payload_sha256 = encode(sha256(convert_to('{"checkpoints": []}'::jsonb::text, 'UTF8')), 'hex')
           WHERE kind = 'checkpoint-archive';
          RETURN NEW;
        END $$;
        CREATE TRIGGER x1_tamper AFTER INSERT ON app.authoring_migration_audit
          FOR EACH ROW EXECUTE FUNCTION app.x1_tamper();`);
      try {
        const before = await fingerprint();
        const r = await cli(liveArgs(manifest, waiveArgs(file)));
        expect(r.code, r.out).toBe(2);
        expect(r.out).toMatch(/no longer equals to_jsonb of the source row/);
        expect(await fingerprint()).toEqual(before);
        expect(await exists("app.blueprint_versions")).toBe(true);
      } finally {
        await pool.query(
          "DROP TRIGGER IF EXISTS x1_tamper ON app.authoring_migration_audit; DROP FUNCTION IF EXISTS app.x1_tamper()"
        );
      }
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
      const plan = await subjectPlan(pool, "checkpoint-archive", refused);
      if (plan === undefined) throw new Error("subject gone");
      const seed = async (over: {
        /** a payload that is NOT the source rows */
        other?: unknown;
        payload_sha256?: string;
        signature?: string;
      }) => {
        await pool.query("DROP TABLE IF EXISTS app.legacy_archive");
        await pool.query(LEGACY_ARCHIVE_DDL);
        const n = plan.params.length;
        const waiverJson = JSON.stringify({
          ...entry.waiver,
          signature: over.signature ?? entry.signature,
        });
        // the honest row is what the drop itself would write: built and hashed by Postgres from the source
        await pool.query(
          over.other === undefined
            ? `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256, waiver)
               SELECT 'checkpoint-archive', $1, s.p, coalesce($${n + 1}::text, ${archiveDigestSql("s.p")}), $${n + 2}::jsonb
                 FROM (SELECT ${subjectPayloadSql(plan)} AS p) s`
            : `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256, waiver)
               SELECT 'checkpoint-archive', $1, s.p, coalesce($${n + 1}::text, ${archiveDigestSql("s.p")}), $${n + 2}::jsonb
                 FROM (SELECT $${n + 3}::jsonb AS p) s`,
          [
            ...plan.params,
            over.payload_sha256 ?? null,
            waiverJson,
            ...(over.other === undefined ? [] : [JSON.stringify(over.other)]),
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
      await seed({ other });
      await attempt("different payload", /not to_jsonb of the live source rows/);
      // a row whose payload does not match its own digest
      await seed({ payload_sha256: "f".repeat(64) });
      await attempt("bad digest", /payload_sha256 does not match/);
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
