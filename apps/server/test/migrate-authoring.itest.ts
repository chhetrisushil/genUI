import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Operation as LoomOperation } from "@loom-ui/core";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { UserFacingError } from "../app/errors";
import { reduceAuthoringOp } from "../app/flows/apply-authoring-operation/flow";
import { createAuthoringService } from "../app/services/authoringBlueprints";
import { PgAuthoringStore } from "../app/services/authoringStore";
import { rollback } from "../app/services/governance";
import { authoringReady, getAuthoringVersion } from "../app/store/authoringVersions";
import { PgContentStore } from "../app/store/content";
import { experienceBlobs } from "../app/store/experiences";
import { getProduction, setApprovalStatus } from "../app/store/governance";
import {
  type AuthoringMigrationReport,
  MIGRATION_ID,
  MIGRATION_LOCK_KEY,
  MigrationLockedError,
  migrateAuthoring,
  verifyAuthoring,
} from "../app/store/migrations/2026-10-authoring-experience";
import { runAuthoringMigrationCli } from "../app/store/migrations/authoringCli";
import {
  type AuthorityWorld,
  LegacyWorld,
  type MainWorld,
  scenarioHistory,
  seedAuthorityWorld,
  seedMainWorld,
  seedQuarantineWorld,
} from "../app/store/migrations/legacy/legacySeed.test-support";
import { inSnapshot } from "../app/store/migrations/snapshot";
import { migrateStatus } from "../app/store/migrations/status";
import { TEST_LOOM_URL, migrateLoomDb, resetAppTables } from "./db";

// Slice 6.2 / A3 against Postgres: the authoring rehash (`migrate:authoring`). The world is built
// with genUI's OLD reducer and the real `v_<40 hex>` addresses (legacySeed.test-support.ts): forks,
// a merge, approvals, votes, promotions and a public link. What these tests defend is AUTHORITY:
// an approval or promotion crosses the rehash only on a proven version; everything else keeps its
// content and loses its authority.

let pool: Pool;
const svc = () =>
  createAuthoringService({
    store: new PgAuthoringStore(),
    reduce: async (input) => reduceAuthoringOp(input),
  });

beforeAll(async () => {
  pool = await migrateLoomDb({ legacy: true });
  experienceBlobs.attach(new PgContentStore(pool));
}, 90_000);
afterAll(async () => {
  if (pool !== undefined) {
    await resetAppTables(pool);
    await pool.end();
  }
});

const one = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T> =>
  (await pool.query(sql, params)).rows[0] as T;
const count = async (sql: string, params: unknown[] = []): Promise<number> =>
  Number((await one<{ n: string }>(sql, params)).n);

/** Every app table's row count and a digest of its rows: "writes nothing" means every digest is equal. */
async function snapshot(): Promise<Record<string, string>> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' ORDER BY tablename"
  );
  const out: Record<string, string> = {};
  for (const { tablename } of rows) {
    const r = await one<{ n: string; d: string | null }>(
      `SELECT count(*) AS n, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS d FROM app.${tablename} t`
    );
    out[tablename] = `${r.n}:${r.d}`;
  }
  return out;
}

const approval = async (id: string) =>
  one<{ status: string; version_hash: string; report_hash: string }>(
    "SELECT status, version_hash, report_hash FROM app.approvals WHERE id = $1",
    [id]
  );
const auditKinds = async (): Promise<string[]> =>
  (
    await pool.query("SELECT DISTINCT kind FROM app.authoring_migration_audit ORDER BY kind")
  ).rows.map((r) => r.kind as string);
const mapped = async (old: string) =>
  one<{
    new_hash: string;
    proven: boolean;
    proof_digest: string;
    legacy_floor: unknown;
    lineage_id: string;
  }>(
    "SELECT new_hash, proven, proof_digest, legacy_floor, lineage_id FROM app.authoring_hash_map WHERE old_hash = $1",
    [old]
  );

describe("the authoring rehash — main world", () => {
  let world: MainWorld;
  let before: Record<string, string>;
  let dry: AuthoringMigrationReport;
  let live: AuthoringMigrationReport;

  beforeAll(async () => {
    await resetAppTables(pool);
    world = await seedMainWorld(new LegacyWorld(pool));
    before = await snapshot();
  }, 60_000);

  it("DRY RUN is the default and writes NOTHING (no row, no table, no blob), yet reports exactly what a live run does", async () => {
    // Drop the additive tables so the dry run has to create them (inside its transaction) and roll back.
    await pool.query(`
      DROP TABLE IF EXISTS app.authoring_order_key_map, app.authoring_report_map, app.authoring_migration_audit;
      ALTER TABLE app.authoring_hash_map DROP COLUMN IF EXISTS proven, DROP COLUMN IF EXISTS proof_digest,
        DROP COLUMN IF EXISTS proof, DROP COLUMN IF EXISTS migration_id;
      ALTER TABLE app.blueprint_promotions DROP COLUMN IF EXISTS migration_status;`);
    const schemaBefore = await one<{ n: string }>(
      "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'app'"
    );
    before = await snapshot();
    dry = await migrateAuthoring(pool, {}); // no options: dry run
    expect(dry.dryRun).toBe(true);
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await one<{ n: string }>(
          "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'app'"
        )
      ).n
    ).toBe(schemaBefore.n);
    expect(await count("SELECT count(*) AS n FROM app.schema_migrations")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM app.authoring_hash_map")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM app.authoring_versions")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM app.content_blobs")).toBe(0);
    // ...and the report is the real thing
    expect(dry.noop).toBe(false);
    expect(dry.lineages.quarantined).toBe(0);
    expect(dry.lineages.newWorldSkipped).toBe(1);
    expect(dry.versions.unconvertible).toBe(0);
    expect(dry.versions.wouldConvert).toBeGreaterThan(20);
    expect(dry.recorded).toBe(false);
    // restore the additive schema for the live run (the server's boot does this)
    await migrateLoomDb({ legacy: true }).then((p) => p.end());
  }, 90_000);

  it("the CLI defaults to a dry run too, and refuses ambiguous or malformed arguments", async () => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const env = { DATABASE_URL_LOOM: TEST_LOOM_URL };
    const snap = await snapshot();
    expect(await runAuthoringMigrationCli([], env, log)).toBe(0);
    expect(lines.join("\n")).toContain("DRY RUN");
    expect(await snapshot()).toEqual(snap);
    expect(await runAuthoringMigrationCli(["--dry-run", "--confirm-live"], env, log)).toBe(2);
    expect(await runAuthoringMigrationCli(["--database-url=postgres://x"], env, log)).toBe(2);
    expect(await runAuthoringMigrationCli(["--nope"], env, log)).toBe(2);
    expect(await runAuthoringMigrationCli(["--verify", "--accept-param-loss"], env, log)).toBe(2);
    const report = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "authmig-")), "r.json");
    expect(await runAuthoringMigrationCli(["--report", report], env, log)).toBe(0);
    expect(JSON.parse(fs.readFileSync(report, "utf8")).dryRun).toBe(true);
    // the boot guard is still closed: nothing was recorded
    expect(await authoringReady(pool)).toBe(false);
  }, 90_000);

  it("a second run holds the advisory lock out", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      await expect(migrateAuthoring(pool, {})).rejects.toBeInstanceOf(MigrationLockedError);
    } finally {
      await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      holder.release();
    }
  });

  it("LIVE: converts every version, rewrites every pointer, and records the migration", async () => {
    live = await migrateAuthoring(pool, { dryRun: false });
    expect(live.dryRun).toBe(false);
    expect(live.recorded).toBe(true);
    expect(live.lineages.quarantined).toBe(0);
    expect(live.versions.unconvertible).toBe(0);
    expect(live.versions.converted).toBe(dry.versions.wouldConvert);
    // the dry run predicted the live run (same code path, same classification)
    expect(live.approvals).toEqual(dry.approvals);
    expect(live.promotions).toEqual(dry.promotions);
    expect(live.unproven.map((u) => u.oldHash).sort()).toEqual(
      dry.unproven.map((u) => u.oldHash).sort()
    );
    expect(live.collisions).toEqual(dry.collisions);

    expect(await authoringReady(pool)).toBe(true);
    expect(
      await count("SELECT count(*) AS n FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])
    ).toBe(1);
    // no pointer is left in the old form; the new-world lineage was never touched
    for (const [t, c] of [
      ["blueprint_lineages", "genesis_version"],
      ["blueprint_lineages", "head_version"],
      ["blueprint_lineages", "forked_from"],
      ["blueprint_operations", "base_version"],
      ["blueprint_operations", "result_version"],
      ["approvals", "version_hash"],
      ["presubmit_reports", "version_hash"],
      ["blueprint_promotions", "version_hash"],
    ] as const)
      expect(
        await count(`SELECT count(*) AS n FROM app.${t} WHERE ${c} ~ '^v_[0-9a-f]{40}$'`),
        `${t}.${c}`
      ).toBe(0);
    expect(live.census.remainingLegacy).toBe(0);
    // every old version has a map row; the old table is untouched
    expect(
      await count(
        "SELECT count(*) AS n FROM app.blueprint_versions v WHERE NOT EXISTS (SELECT 1 FROM app.authoring_hash_map m WHERE m.old_hash = v.version_hash)"
      )
    ).toBe(0);
    // every stored op is a valid loom-ui Operation
    for (const r of (await pool.query("SELECT op FROM app.blueprint_operations")).rows)
      expect(LoomOperation.safeParse(r.op).success, JSON.stringify(r.op)).toBe(true);
    // the migration's own scrub, with the NEW service code, reproduces every stored hash (forks included)
    for (const id of ["bp_l1", "bp_l2", "bp_l4", "bp_l9", "bp_l10"]) {
      const s = await svc().scrubBlueprint({ blueprintId: id });
      expect(s.matchesStored, id).toBe(true);
    }
  }, 120_000);

  it("the fork defect is corrected: a fork's versions are filed under the FORK, and the report says so", async () => {
    const child = world.versions.bp_l2 as { versionHash: string }[];
    const head = await getAuthoringVersion(
      (await mapped((child[2] as { versionHash: string }).versionHash)).new_hash
    );
    expect(head?.experienceId).toBe("bp_l2");
    expect(live.correctedExperienceIds).toBeGreaterThanOrEqual(2);
    expect(live.versionDetails.some((v) => v.experienceIdCorrected?.to === "bp_l2")).toBe(true);
    // the barrier stays the parent's
    const barrier = await getAuthoringVersion(
      (await mapped((child[0] as { versionHash: string }).versionHash)).new_hash
    );
    expect(barrier?.experienceId).toBe("bp_l1");
  });

  it("an approval carries onto a PROVEN version only — with an audit row naming the proof", async () => {
    for (const id of ["ap_l1_ok", "ap_l2_ok", "ap_l3_ok", "ap_l9_ok", "ap_l10_ok"]) {
      const a = await approval(id);
      const w = world.approvals[id] as { version: string };
      const m = await mapped(w.version);
      expect(m.proven, id).toBe(true);
      expect(a.status, id).toBe("approved");
      expect(a.version_hash, id).toBe(m.new_hash);
      expect(a.report_hash, id).toMatch(/^r_[0-9a-f]{40}$/);
      const aud = await one<{ new: { proof: string } }>(
        "SELECT new FROM app.authoring_migration_audit WHERE kind = 'approval-carried' AND subject_id = $1",
        [id]
      );
      expect(aud.new.proof, id).toBe(m.proof_digest);
    }
    // the report was recomputed over the NEW version and is stored under that address
    const a = await approval("ap_l1_ok");
    expect(
      await count(
        "SELECT count(*) AS n FROM app.presubmit_reports WHERE report_hash = $1 AND version_hash = $2",
        [a.report_hash, a.version_hash]
      )
    ).toBe(1);
    expect(live.approvals.carried).toBeGreaterThanOrEqual(7);
  });

  it("counts the CARRIED approvals that fail the two-person rule (the 'needs re-approval' section)", async () => {
    // After the rehash every `approved` row was carried; judge them on the durable votes.
    const failing = (
      await pool.query<{ id: string }>(
        `SELECT a.id FROM app.approvals a
          WHERE a.status = 'approved'
            AND a.id IN (SELECT subject_id FROM app.authoring_migration_audit WHERE kind = 'approval-carried')
            AND NOT EXISTS (
            SELECT 1 FROM app.approval_votes v
             WHERE v.approval_id = a.id AND v.decision = 'approve'
               AND v.approver <> a.created_by AND a.approvers ? v.approver)`
      )
    ).rows.map((r) => r.id);
    expect(failing.length).toBeGreaterThan(0); // the legacy seeds are self-created: not vacuous
    expect(live.approvals.needsReapprovalIds.slice().sort()).toEqual(failing.slice().sort());
    expect(live.approvals.needsReapproval).toBe(failing.length);
    expect(live.approvals.needsReapproval).toBeLessThanOrEqual(live.approvals.carried);
  });

  it("NO authority is carried for a REORDERED version (tied order keys stored out of id order): content kept, approval superseded, promotion not carried", async () => {
    const v = (world.versions.bp_l4 as { versionHash: string }[])[0] as { versionHash: string };
    const m = await mapped(v.versionHash);
    expect(m.new_hash).toMatch(/^sha256:/); // STILL migrated
    expect(m.proven).toBe(false);
    expect(await getAuthoringVersion(m.new_hash)).toBeDefined();
    const a = await approval("ap_l4_ok");
    expect(a.status).toBe("superseded");
    expect(a.version_hash).toBe(m.new_hash); // the history points at the new content
    const p = await one<{ migration_status: string | null; version_hash: string }>(
      "SELECT migration_status, version_hash FROM app.blueprint_promotions WHERE id = 'promo_l4'"
    );
    expect(p.migration_status).toBe("uncarried");
    expect(p.version_hash).toBe(m.new_hash);
    expect(await getProduction("bp_l4")).toBeUndefined(); // nothing is in production
    // ...and ROLLBACK cannot put the unproven content back: the only promotion is uncarried
    await expect(
      rollback({ blueprintId: "bp_l4", versionHash: m.new_hash, actor: "alice" })
    ).rejects.toMatchObject({ status: 422 });
    expect(await getProduction("bp_l4")).toBeUndefined();
    expect(
      await count("SELECT count(*) AS n FROM app.blueprint_promotions WHERE blueprint_id = 'bp_l4'")
    ).toBe(1);
    expect(live.unproven.find((u) => u.oldHash === v.versionHash)?.reasons.join()).toMatch(
      /tied-order-reorders/
    );
  });

  it("NO authority is carried for a TAMPERED version (the row no longer hashes to its address) or one with message params", async () => {
    const t = await mapped(world.tampered);
    expect(t.new_hash).toMatch(/^sha256:/);
    expect(t.proven).toBe(false);
    expect((await approval("ap_l6_ok")).status).toBe("superseded");
    expect(live.unproven.find((u) => u.oldHash === world.tampered)?.reasons).toContain(
      "old-hash-mismatch"
    );
    const p = await mapped((world.approvals.ap_l5_ok as { version: string }).version);
    expect(p.proven).toBe(false);
    expect((await approval("ap_l5_ok")).status).toBe("superseded");
  });

  it("pending approvals are superseded, rejected ones stay rejected, votes are all retained", async () => {
    expect((await approval("ap_l1_pend")).status).toBe("superseded");
    expect((await approval("ap_l1_rej")).status).toBe("rejected");
    expect(await count("SELECT count(*) AS n FROM app.approval_votes")).toBe(3);
    expect(live.votes.count).toBe(3);
    expect(live.approvals.pendingSuperseded).toBe(1);
  });

  it("the promotion of a proven, approved version is carried and the production pointer still resolves; the public link is unchanged", async () => {
    const prod = await getProduction("bp_l1");
    expect(prod?.versionHash).toBe(
      (
        await mapped(
          ((world.versions.bp_l1 as { versionHash: string }[])[4] as { versionHash: string })
            .versionHash
        )
      ).new_hash
    );
    expect((await approval("ap_l1_ok")).report_hash).toBe(prod?.reportHash);
    expect(await one("SELECT token, blueprint_id FROM app.authoring_public_links")).toEqual({
      token: "tok_l1",
      blueprint_id: "bp_l1",
    });
    expect(live.publicLinks).toEqual({ count: 1, unchanged: true });
  });

  it("old->new COLLISIONS are re-derived and reported; members that DISAGREE carry nothing, members that AGREE carry", async () => {
    const [d1, d2] = world.collisions.disagree;
    const [a1, a2] = world.collisions.agree;
    expect((await mapped(d1)).new_hash).toBe((await mapped(d2)).new_hash);
    expect((await mapped(a1)).new_hash).toBe((await mapped(a2)).new_hash);
    const groups = (
      await pool.query(
        "SELECT new_hash, array_agg(old_hash ORDER BY old_hash) AS olds FROM app.authoring_hash_map GROUP BY new_hash HAVING count(*) > 1"
      )
    ).rows;
    expect(groups.map((g) => g.olds)).toEqual(
      expect.arrayContaining([[d1, d2].sort(), [a1, a2].sort()])
    );
    expect(live.collisions.length).toBe(groups.length);
    const byOld = (o: string) => live.collisions.find((c) => c.oldHashes.includes(o));
    expect(byOld(d1)?.decision).toBe("carried-none");
    expect(byOld(d1)?.reason).toBe("collision-disagree");
    expect(byOld(a1)?.decision).toBe("carried-all");
    // disagree: the lone approval is NOT carried
    expect((await approval("ap_l7_ok")).status).toBe("superseded");
    expect(live.approvals.byReason["collision-disagree"]).toBe(1);
    // agree: both are
    expect((await approval("ap_l8_a")).status).toBe("approved");
    expect((await approval("ap_l8_b")).status).toBe("approved");
    // the floor each colliding version had is preserved verbatim in its sidecar row
    expect((await mapped(d1)).legacy_floor).not.toEqual((await mapped(d2)).legacy_floor);
    // the two evidence reports about the same new version merged into one (no PK clash)
    expect(live.reports.merged).toBeGreaterThanOrEqual(1);
  });

  it("a QuickJS source is read back from the content store, and a re-keyed order key is persisted", async () => {
    const v = world.versions.bp_l9 as { versionHash: string }[];
    const exp = await getAuthoringVersion(
      (await mapped((v[v.length - 1] as { versionHash: string }).versionHash)).new_hash
    );
    const spec = Object.values(exp?.providers ?? {}).find((p) => p.reshaping.engine === "QuickJS");
    expect(spec).toBeDefined();
    const bytes = await experienceBlobs.get({
      __loomContent: (spec as { reshaping: { scriptRef: string } }).reshaping.scriptRef,
    });
    expect(new TextDecoder().decode(bytes as Uint8Array)).toContain("type: 'metric'");
    expect(live.orderKeys.rekeyed).toBeGreaterThan(0);
    expect(await count("SELECT count(*) AS n FROM app.authoring_order_key_map")).toBe(
      live.orderKeys.rekeyed
    );
  });

  it("the new-world lineage was neither quarantined, failed on, nor touched", async () => {
    expect(
      await one(
        "SELECT genesis_version, head_version FROM app.blueprint_lineages WHERE id = 'lin_new'"
      )
    ).toEqual({
      genesis_version: world.newWorld.genesis,
      head_version: `sha256:${"b".repeat(64)}`,
    });
    expect((await approval("ap_new")).status).toBe("approved");
    expect((await approval("ap_new")).report_hash).toBe("r_new");
    expect(
      await count(
        "SELECT count(*) AS n FROM app.blueprint_promotions WHERE id = 'promo_new' AND migration_status IS NULL"
      )
    ).toBe(1);
    expect(live.lineageDetails.find((l) => l.id === "lin_new")?.status).toBe("new-world-skipped");
    expect(await auditKinds()).toEqual(
      expect.arrayContaining([
        "approval-carried",
        "approval-not-carried",
        "approval-superseded-pending",
        "promotion-not-carried",
        "hash-collision",
      ])
    );
    expect(
      await count(
        "SELECT count(*) AS n FROM app.authoring_migration_audit WHERE subject_id LIKE '%lin_new%' OR subject_id = 'ap_new'"
      )
    ).toBe(0);
  });

  it("a RE-RUN is a no-op: nothing is written, not even the migration record", async () => {
    const snap = await snapshot();
    const again = await migrateAuthoring(pool, { dryRun: false });
    expect(again.noop).toBe(true);
    expect(again.recorded).toBe(false);
    expect(await snapshot()).toEqual(snap);
    const dryAgain = await migrateAuthoring(pool, {});
    expect(dryAgain.noop).toBe(true);
    expect(await snapshot()).toEqual(snap);
  });

  it("--verify: scrub on the new hashes, the census, and `convertedAll`", async () => {
    const v = await inSnapshot(pool, verifyAuthoring);
    expect(v.unmapped).toEqual([]);
    expect(v.legacyPointers).toBe(0);
    expect(v.replayMismatches).toEqual([]);
    expect(v.unprovenWithAuthority).toEqual([]);
    expect(v.recorded).toBe(true);
    expect(v.convertedAll).toBe(true);
    expect(
      await runAuthoringMigrationCli(
        ["--verify"],
        { DATABASE_URL_LOOM: TEST_LOOM_URL },
        () => undefined
      )
    ).toBe(0);
  });
});

describe("the authoring rehash — audit rows are append-only per run", () => {
  it("a second run that does work appends under its own run id and never rewrites an earlier run's evidence", async () => {
    await resetAppTables(pool);
    const w = new LegacyWorld(pool);
    await seedMainWorld(w);
    await migrateAuthoring(pool, { dryRun: false });
    const first = (
      await pool.query(
        "SELECT id, kind, subject_id, old::text AS old, new::text AS new, run_id FROM app.authoring_migration_audit ORDER BY id"
      )
    ).rows;
    expect(first.length).toBeGreaterThan(5);
    const runs = new Set(first.map((r) => r.run_id as string));
    expect(runs.size).toBe(1);
    expect([...runs][0]).toMatch(/^run_/);
    // new legacy work appears (a late lineage with a pending approval), then a second live run
    const { genesis, ops } = scenarioHistory("bound-builtin-reshaper", "bp_late");
    const v = await w.history({ id: "bp_late", title: "Late", owner: "alice", genesis, ops });
    await w.approval({
      id: "ap_late",
      lineage: "bp_late",
      version: (v[v.length - 1] as { versionHash: string }).versionHash,
      status: "pending",
    });
    const again = await migrateAuthoring(pool, { dryRun: false });
    expect(again.noop).toBe(false);
    const after = (
      await pool.query(
        "SELECT id, kind, subject_id, old::text AS old, new::text AS new, run_id FROM app.authoring_migration_audit ORDER BY id"
      )
    ).rows;
    // every earlier row is byte-identical; the new run only ADDED rows, under a different run id
    const byId = new Map(after.map((r) => [r.id as string, r]));
    for (const r of first) expect(byId.get(r.id as string), r.id as string).toEqual(r);
    const added = after.filter((r) => !first.some((f) => f.id === r.id));
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((r) => !runs.has(r.run_id as string))).toBe(true);
    expect(
      added.some((r) => r.kind === "approval-superseded-pending" && r.subject_id === "ap_late")
    ).toBe(true);
  }, 180_000);
});

describe("the authoring rehash — every carry gate is load-bearing (authority world)", () => {
  let aw: AuthorityWorld;
  let dry: AuthoringMigrationReport;
  let live: AuthoringMigrationReport;
  const auditNew = async (kind: string, subject: string) =>
    (
      await one<{ new: { reason?: string; status?: string } }>(
        "SELECT new FROM app.authoring_migration_audit WHERE kind = $1 AND subject_id = $2",
        [kind, subject]
      )
    ).new;
  const promo = async (id: string) =>
    one<{ migration_status: string | null; version_hash: string }>(
      "SELECT migration_status, version_hash FROM app.blueprint_promotions WHERE id = $1",
      [id]
    );

  beforeAll(async () => {
    await resetAppTables(pool);
    aw = await seedAuthorityWorld(new LegacyWorld(pool));
    dry = await migrateAuthoring(pool, {});
    live = await migrateAuthoring(pool, { dryRun: false });
  }, 120_000);

  it("the dry run flags the shared-old-hash loser lineage in a section of its own, and the CLI prints it loudly", async () => {
    const head = (aw.v.bp_s1 as { versionHash: string }[])[1]?.versionHash as string;
    expect(dry.sharedOldHashLosers).toEqual([{ lineage: "bp_s2", version: head, owner: "bp_s1" }]);
    expect(live.sharedOldHashLosers).toEqual(dry.sharedOldHashLosers);
    expect(dry.approvals).toEqual(live.approvals);
    expect(dry.promotions).toEqual(live.promotions);
    const lines: string[] = [];
    await resetAppTables(pool);
    await seedAuthorityWorld(new LegacyWorld(pool));
    const rc = await runAuthoringMigrationCli([], { DATABASE_URL_LOOM: TEST_LOOM_URL }, (l) =>
      lines.push(l)
    );
    expect(rc).toBe(1); // the dry run is the gate
    const text = lines.join("\n");
    expect(text).toContain("SHARED-OLD-HASH LOSER LINEAGES (1)");
    expect(text).toContain("lineage bp_s2 reaches");
    expect(text).toContain("blocks the 6.3 drop");
    // the LIVE run commits but still has the loser to review: its own code, not the dry-run gate's
    const liveLines: string[] = [];
    expect(
      await runAuthoringMigrationCli(
        ["--confirm-live"],
        { DATABASE_URL_LOOM: TEST_LOOM_URL },
        (l) => liveLines.push(l)
      )
    ).toBe(3);
    expect(await authoringReady(pool)).toBe(true); // it did commit
    const help: string[] = [];
    expect(await runAuthoringMigrationCli(["--help"], {}, (l) => help.push(l))).toBe(0);
    expect(help.join("\n")).toMatch(/3 {2}a LIVE run committed/);
    // restore the live state the following tests read
    await resetAppTables(pool);
    aw = await seedAuthorityWorld(new LegacyWorld(pool));
    live = await migrateAuthoring(pool, { dryRun: false });
  }, 180_000);

  it("EVIDENCE gate: an approval whose report is missing, or is about another version, is superseded", async () => {
    expect((await approval("ap_ev_missing")).status).toBe("superseded");
    expect((await auditNew("approval-not-carried", "ap_ev_missing")).reason).toBe("report-missing");
    expect((await approval("ap_ev_other")).status).toBe("superseded");
    expect((await auditNew("approval-not-carried", "ap_ev_other")).reason).toBe(
      "report-version-mismatch"
    );
    // the control with intact evidence is carried, so the two above are the evidence gate alone
    expect((await approval("ap_ev_good")).status).toBe("approved");
    expect((await promo("promo_ev_good")).migration_status).toBeNull();
    expect(live.approvals.byReason["report-missing"]).toBe(1);
    expect(live.approvals.byReason["report-version-mismatch"]).toBe(1);
  });

  it("LINEAGE-REPLAY gate: a shared-old-hash loser and a broken-chain lineage hold an approved, PROVEN version and a promotion — neither authority is carried", async () => {
    const head = (aw.v.bp_s1 as { versionHash: string }[])[1]?.versionHash as string;
    const m = await mapped(head);
    expect(m.proven).toBe(true); // the version itself is fine
    // the owner lineage keeps its authority
    expect((await approval("ap_s1")).status).toBe("approved");
    expect((await promo("promo_s1")).migration_status).toBeNull();
    expect((await getProduction("bp_s1"))?.versionHash).toBe(m.new_hash);
    // the loser keeps content and loses authority
    expect((await approval("ap_s2")).status).toBe("superseded");
    expect((await auditNew("approval-not-carried", "ap_s2")).reason).toBe(
      "lineage-replay-mismatch"
    );
    expect((await promo("promo_s2")).migration_status).toBe("uncarried");
    expect(await getProduction("bp_s2")).toBeUndefined();
    expect(live.lineageDetails.find((l) => l.id === "bp_s2")?.replay).toBe("mismatch");
    // the broken chain
    const chainHead = (aw.v.bp_chain as { versionHash: string }[])[2]?.versionHash as string;
    expect((await mapped(chainHead)).proven).toBe(true);
    expect((await approval("ap_chain")).status).toBe("superseded");
    expect((await promo("promo_chain")).migration_status).toBe("uncarried");
    expect(await getProduction("bp_chain")).toBeUndefined();
    expect(live.lineageDetails.find((l) => l.id === "bp_chain")?.replayReasons.join()).toMatch(
      /op-chain-broken/
    );
  });

  it("COLLISION gate: every member approved, but one is unproven (a tampered address) — NONE is carried", async () => {
    const [good, twin] = aw.unprovenCollision;
    expect((await mapped(good)).new_hash).toBe((await mapped(twin)).new_hash);
    expect((await mapped(good)).proven).toBe(true);
    expect((await mapped(twin)).proven).toBe(false);
    expect((await approval("ap_cu_good")).status).toBe("superseded");
    expect((await auditNew("approval-not-carried", "ap_cu_good")).reason).toBe(
      "collision-member-unproven"
    );
    expect((await approval("ap_cu_twin")).status).toBe("superseded");
    const k = live.collisions.find((c) => c.oldHashes.includes(good));
    expect(k).toMatchObject({ decision: "carried-none", reason: "collision-member-unproven" });
  });

  it("VERSION-PROVEN gate: the unproven twin never carries on its own either", async () => {
    const [, twin] = aw.unprovenCollision;
    const e = await auditNew("approval-not-carried", "ap_cu_twin");
    expect(["unproven", "collision-member-unproven"]).toContain(e.reason);
    expect((await mapped(twin)).proven).toBe(false);
  });

  it("APPROVAL-CARRIED gate: a promotion on a proven version in a replaying lineage, whose cited approval was not carried, is not carried", async () => {
    const e1 = (aw.v.bp_ev as { versionHash: string }[])[1]?.versionHash as string;
    expect((await mapped(e1)).proven).toBe(true);
    expect((await promo("promo_ev_gate")).migration_status).toBe("uncarried");
    expect((await auditNew("promotion-not-carried", "promo_ev_gate")).reason).toBe(
      "approval-not-carried"
    );
  });

  it("APPROVAL-SAME-VERSION gate: a promotion citing a CARRIED approval of another version is not carried", async () => {
    expect((await approval("ap_ev_good")).status).toBe("approved");
    expect((await promo("promo_ev_xver")).migration_status).toBe("uncarried");
    expect((await auditNew("promotion-not-carried", "promo_ev_xver")).reason).toBe(
      "approval-version-mismatch"
    );
  });

  it("dangling approvals and promotions (a version that was never stored) lose their authority, with audit rows", async () => {
    expect((await approval("ap_ghost")).status).toBe("superseded");
    expect((await approval("ap_ghost_pend")).status).toBe("superseded");
    expect((await auditNew("approval-not-carried", "ap_ghost")).reason).toBe("dangling-version");
    expect((await promo("promo_ghost")).migration_status).toBe("uncarried");
    expect((await promo("promo_ghost")).version_hash).toBe(aw.ghost);
    expect(await getProduction("bp_cu")).toBeUndefined();
    expect(live.approvals.byReason["dangling-version"]).toBe(2);
  });

  it("--verify: a replay-mismatch lineage keeps convertedAll false (it blocks the 6.3 drop); an unproven version holding a CARRIED promotion is reported too", async () => {
    const v = await inSnapshot(pool, verifyAuthoring);
    expect(v.convertedAll).toBe(false);
    expect([...new Set(v.replayMismatches.map((m) => m.lineage))].sort()).toEqual([
      "bp_chain",
      "bp_s2",
    ]);
    expect(v.unprovenWithAuthority).toEqual([]);
    // an unproven version whose promotion still counts is authority the migration must never leave
    const [, twin] = aw.unprovenCollision;
    const twinNew = (await mapped(twin)).new_hash;
    await pool.query(
      `INSERT INTO app.blueprint_promotions (id, blueprint_id, version_hash, report_hash, approval_id, action, actor)
       VALUES ('promo_forged', 'bp_cu', $1, 'r_x', 'ap_cu_twin', 'promote', 'mallory')`,
      [twinNew]
    );
    expect((await inSnapshot(pool, verifyAuthoring)).unprovenWithAuthority).toContain(twin);
    await pool.query("DELETE FROM app.blueprint_promotions WHERE id = 'promo_forged'");
  });

  it("ROLLBACK is an authority path: never to an uncarried promotion, never on a superseded approval", async () => {
    const rb = aw.v.bp_rb as { versionHash: string }[];
    const v1 = (await mapped((rb[1] as { versionHash: string }).versionHash)).new_hash;
    const v2 = (await mapped((rb[2] as { versionHash: string }).versionHash)).new_hash;
    expect((await getProduction("bp_rb"))?.versionHash).toBe(v2);
    // an uncarried promotion is history
    const refused = async (hash: string) =>
      rollback({ blueprintId: "bp_rb", versionHash: hash, actor: "alice" }).then(
        () => undefined,
        (e: unknown) => e
      );
    await pool.query(
      "UPDATE app.blueprint_promotions SET migration_status = 'uncarried' WHERE id = 'promo_rb1'"
    );
    const e1 = await refused(v1);
    expect(e1).toBeInstanceOf(UserFacingError);
    expect((e1 as UserFacingError).status).toBe(422);
    await pool.query(
      "UPDATE app.blueprint_promotions SET migration_status = NULL WHERE id = 'promo_rb1'"
    );
    // an approval no longer approved
    await pool.query("UPDATE app.approvals SET status = 'superseded' WHERE id = 'ap_rb1'");
    const e2 = await refused(v1);
    expect(e2).toBeInstanceOf(UserFacingError);
    expect((e2 as UserFacingError).status).toBe(422);
    expect((await getProduction("bp_rb"))?.versionHash).toBe(v2); // nothing moved
    expect(
      await count("SELECT count(*) AS n FROM app.blueprint_promotions WHERE action = 'rollback'")
    ).toBe(0);
    // an approval about ANOTHER version does not authorise it either
    await pool.query(
      "UPDATE app.approvals SET status = 'approved', version_hash = $2 WHERE id = $1",
      ["ap_rb1", v2]
    );
    expect(await refused(v1)).toBeInstanceOf(UserFacingError);
    // a NEWER promotion of the same version citing a superseded approval must not shadow the older
    // one whose approval is still approved: rollback walks to the first that qualifies
    await pool.query(
      `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, status, execution_id, created_by)
       VALUES ('ap_rb1_shadow', 'bp_rb', $1, 'r_x', 'superseded', 'ap_rb1_shadow', 'alice')`,
      [v1]
    );
    await pool.query(
      // dated just BEFORE the v2 promotion (so v2 stays in production) and after promo_rb1 (so it is
      // the newest promotion of v1, i.e. the one the old first-match logic would have picked)
      `INSERT INTO app.blueprint_promotions (id, blueprint_id, version_hash, report_hash, approval_id, action, actor, created_at)
       SELECT 'promo_rb1_shadow', 'bp_rb', $1, 'r_x', 'ap_rb1_shadow', 'promote', 'alice', created_at - interval '1 microsecond'
       FROM app.blueprint_promotions WHERE id = 'promo_rb2'`,
      [v1]
    );
    expect(await refused(v1)).toBeInstanceOf(UserFacingError); // ap_rb1 still points at v2 here
    // with intact authority the rollback works, and lands as a carried (NULL) row that is served
    await pool.query("UPDATE app.approvals SET version_hash = $2 WHERE id = $1", ["ap_rb1", v1]);
    // The legacy approval was self-created with no listed approver: the two-person rule refuses to
    // re-spend it until a second person has approved (it is NOT grandfathered).
    const e4 = await refused(v1);
    expect(e4).toBeInstanceOf(UserFacingError);
    expect((e4 as UserFacingError).status).toBe(422);
    expect((e4 as UserFacingError).message).toContain("two-person rule");
    await pool.query(
      "UPDATE app.approvals SET approvers = '[\"alice\",\"bob\"]' WHERE id = 'ap_rb1'"
    );
    await pool.query(
      "INSERT INTO app.approval_votes (id, approval_id, approver, decision) VALUES ('vote_rb1_bob', 'ap_rb1', 'bob', 'approve') ON CONFLICT DO NOTHING"
    );
    const ok = await rollback({ blueprintId: "bp_rb", versionHash: v1, actor: "alice" });
    expect(ok.action).toBe("rollback");
    expect(ok.approvalId).toBe("ap_rb1"); // the older, still-approved promotion, not the shadow
    expect((await getProduction("bp_rb"))?.versionHash).toBe(v1);
    // and a loser lineage / uncarried-only lineage cannot be rolled back at all
    const sHead = (
      await mapped((aw.v.bp_s1 as { versionHash: string }[])[1]?.versionHash as string)
    ).new_hash;
    const e3 = await rollback({ blueprintId: "bp_s2", versionHash: sHead, actor: "alice" }).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((e3 as UserFacingError).status).toBe(422);
    expect(await getProduction("bp_s2")).toBeUndefined();
  });

  it("settling an approval is conditional on it still being PENDING (a vote racing the migration cannot write `approved` onto a superseded row)", async () => {
    for (const [id, status] of [
      ["ap_race_sup", "superseded"],
      ["ap_race_pend", "pending"],
    ] as const)
      await pool.query(
        `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, status, execution_id, created_by)
         VALUES ($1, 'bp_rb', 'sha256:${"c".repeat(64)}', 'r_x', $2, $1, 'alice')`,
        [id, status]
      );
    expect(await setApprovalStatus("ap_race_sup", "approved")).toBe(false);
    expect((await approval("ap_race_sup")).status).toBe("superseded");
    expect(await setApprovalStatus("ap_race_pend", "approved")).toBe(true);
    expect((await approval("ap_race_pend")).status).toBe("approved");
    expect(await setApprovalStatus("ap_race_pend", "rejected")).toBe(false); // settled once
    expect((await approval("ap_race_pend")).status).toBe("approved");
  });
});

describe("the authoring rehash — a lineage that cannot be converted", () => {
  let healthy: { versionHash: string }[];
  let bad: string;

  beforeAll(async () => {
    await resetAppTables(pool);
    const s = await seedQuarantineWorld(new LegacyWorld(pool));
    healthy = s.healthy;
    bad = s.badGenesis;
  }, 60_000);

  it("is QUARANTINED with its dependents and left legacy; the healthy lineage migrates; nothing is recorded, so the boot guard stays closed", async () => {
    const report = await migrateAuthoring(pool, { dryRun: false });
    expect(report.lineages.quarantined).toBe(2);
    expect(report.versions.unconvertible).toBe(1);
    expect(report.unconvertible[0]?.reasons.join()).toMatch(/malformed|not-convertible/);
    expect(report.recorded).toBe(false);
    expect(await authoringReady(pool)).toBe(false);
    // the healthy lineage moved and kept its approval
    const head = (healthy[healthy.length - 1] as { versionHash: string }).versionHash;
    expect(
      await count(
        "SELECT count(*) AS n FROM app.blueprint_lineages WHERE id = 'bp_ok' AND head_version ~ '^sha256:'"
      )
    ).toBe(1);
    expect((await approval("ap_ok")).status).toBe("approved");
    expect((await approval("ap_ok")).version_hash).toBe((await mapped(head)).new_hash);
    // the quarantined ones are byte-for-byte what they were
    expect((await approval("ap_bad")).status).toBe("approved");
    expect((await approval("ap_bad")).version_hash).toBe(bad);
    expect(
      await count(
        "SELECT count(*) AS n FROM app.blueprint_lineages WHERE id IN ('bp_bad','bp_forkbad') AND genesis_version = $1",
        [bad]
      )
    ).toBe(2);
    expect(
      await count("SELECT count(*) AS n FROM app.authoring_hash_map WHERE old_hash = $1", [bad])
    ).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM app.authoring_migration_audit WHERE kind = 'lineage-quarantined'"
      )
    ).toBe(2);
    // verify says no
    expect((await inSnapshot(pool, verifyAuthoring)).convertedAll).toBe(false);
    expect(
      await runAuthoringMigrationCli([], { DATABASE_URL_LOOM: TEST_LOOM_URL }, () => undefined)
    ).toBe(1);
  }, 120_000);
});

describe("the authoring rehash — a crash mid-run", () => {
  it("resumes: versions already converted are kept, and the end state is the same as a clean run", async () => {
    await resetAppTables(pool);
    await seedMainWorld(new LegacyWorld(pool));
    await expect(
      migrateAuthoring(pool, {
        dryRun: false,
        onProgress: (done) => {
          if (done === 6) throw new Error("injected: connection reset");
        },
      })
    ).rejects.toThrow(/injected/);
    // six versions committed; nothing in phase 2 happened
    expect(await count("SELECT count(*) AS n FROM app.authoring_hash_map")).toBe(6);
    expect(await count("SELECT count(*) AS n FROM app.schema_migrations")).toBe(0);
    expect(
      await count(
        "SELECT count(*) AS n FROM app.blueprint_lineages WHERE genesis_version ~ '^sha256:'"
      )
    ).toBe(1); // only lin_new
    const done = await migrateAuthoring(pool, { dryRun: false });
    expect(done.recorded).toBe(true);
    expect(done.versions.alreadyConverted).toBe(6);
    expect((await inSnapshot(pool, verifyAuthoring)).convertedAll).toBe(true);
    expect(done.approvals.carried).toBeGreaterThanOrEqual(7);
  }, 120_000);
});

describe("the authoring rehash — --accept-param-loss", () => {
  it("converts a message that carries params by dropping them, audits what was dropped, and STILL carries no authority", async () => {
    await resetAppTables(pool);
    const world = await seedMainWorld(new LegacyWorld(pool));
    const refused = await migrateAuthoring(pool, { dryRun: true });
    expect(
      refused.unproven.find((u) => u.reasons.includes("message-params-unsupported"))
    ).toBeDefined();
    const accepted = await migrateAuthoring(pool, { dryRun: false, acceptParamLoss: true });
    const v = (world.approvals.ap_l5_ok as { version: string }).version;
    const m = await mapped(v);
    expect(m.new_hash).toMatch(/^sha256:/);
    expect(m.proven).toBe(false); // the params cannot be projected back: a DIFFERENCE, never a pass
    expect((await approval("ap_l5_ok")).status).toBe("superseded");
    const aud = await one<{ new: { params: { params: Record<string, unknown> }[] } }>(
      "SELECT new FROM app.authoring_migration_audit WHERE kind = 'params-dropped' AND subject_id = $1",
      [v]
    );
    expect(JSON.stringify(aud.new.params)).toContain('"n"');
    expect(accepted.acceptParamLoss).toBe(true);
  }, 120_000);
});

describe("the authoring rehash — a new-world-only estate (nothing to convert)", () => {
  const unrecorded = async (): Promise<number> => {
    const r = await inSnapshot(pool, (c) => migrateStatus(c));
    return r.blockers.filter((b) => b.class === "authoring-migration-unrecorded").length;
  };

  beforeAll(async () => {
    await resetAppTables(pool);
    await pool.query(
      `INSERT INTO app.blueprint_lineages (id, title, owner_id, genesis_version, head_version, source_kind)
       VALUES ('lin_only_new', 'New world', 'alice', $1, $1, 'prompt')`,
      [`sha256:${"a".repeat(64)}`]
    );
  }, 60_000);

  it("a DRY RUN writes nothing and leaves the migration unrecorded", async () => {
    const before = await snapshot();
    const dry = await migrateAuthoring(pool, {});
    expect(dry.noop).toBe(true);
    expect(dry.recorded).toBe(false);
    expect(await snapshot()).toEqual(before);
    expect(
      await count("SELECT count(*) AS n FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])
    ).toBe(0);
    expect(await unrecorded()).toBe(1);
  });

  it("a LIVE run records the migration, so migrate:status stops reporting authoring-migration-unrecorded", async () => {
    const live = await migrateAuthoring(pool, { dryRun: false });
    expect(live.noop).toBe(true);
    expect(live.recorded).toBe(true);
    const row = await one<{
      report: { noop: boolean; lineages: { legacy: number; newWorldSkipped: number } };
    }>("SELECT report FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID]);
    expect(row.report.noop).toBe(true);
    expect(row.report.lineages).toEqual({ legacy: 0, newWorldSkipped: 1 });
    expect(await unrecorded()).toBe(0);
  });

  it("a re-run is idempotent: the first record stays", async () => {
    const snap = await snapshot();
    const again = await migrateAuthoring(pool, { dryRun: false });
    expect(again.recorded).toBe(false);
    expect(await snapshot()).toEqual(snap);
  });
});
