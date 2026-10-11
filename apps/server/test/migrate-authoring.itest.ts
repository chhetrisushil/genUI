import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Operation as LoomOperation } from "@loom-ui/core";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reduceAuthoringOp } from "../app/flows/apply-authoring-operation/flow";
import { createAuthoringService } from "../app/services/authoringBlueprints";
import { PgAuthoringStore } from "../app/services/authoringStore";
import { authoringReady, getAuthoringVersion } from "../app/store/authoringVersions";
import { PgContentStore } from "../app/store/content";
import { experienceBlobs } from "../app/store/experiences";
import { getProduction } from "../app/store/governance";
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
  LegacyWorld,
  type MainWorld,
  seedMainWorld,
  seedQuarantineWorld,
} from "../app/store/migrations/legacySeed.test-support";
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
  pool = await migrateLoomDb();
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
    await migrateLoomDb().then((p) => p.end());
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
    const v = await verifyAuthoring(pool);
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
    expect((await verifyAuthoring(pool)).convertedAll).toBe(false);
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
    expect((await verifyAuthoring(pool)).convertedAll).toBe(true);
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
