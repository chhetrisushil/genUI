import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { legacyFixtures } from "../app/experience/fixtures.test-support";
import { createDashboard, deleteDashboard } from "../app/store/dashboards";
import { LEGACY_ARCHIVE_DDL, archiveDigestSql } from "../app/store/migrations/archive";
import { makeSigningWorld, signWaiver } from "../app/store/migrations/waiverSigning.test-support";
import {
  type SignedWaiver,
  type Waiver,
  sshKeygenAvailable,
  waiverContentDigest,
} from "../app/store/migrations/waivers";
import {
  SCHEMA_GENERATION_ID,
  SchemaGenerationRefused,
  assertSchemaGeneration,
  readSchemaGeneration,
} from "../app/store/schemaGeneration";
import { TEST_DOMAIN_URL, TEST_LOOM_URL, migrateLoomDb, seedDomainDb } from "./db";
import { apiClient, login, startTestServer } from "./server";

// The dashboard boot guard (6.3 D1b, user ruling U-S) against Postgres, and at PROCESS level: the
// real `app/main.ts` exits 1 with the fix when an unconverted checkpoint exists, and every other
// itest file boots the real server against this same database - which is the "starts clean" half
// (a guard that refused a healthy database would fail all of them).
//
// A checkpoint with no version is accepted in exactly two ways: a REAL X1 archive row, or a VALID
// SIGNED WAIVER supplied now (GENUI_WAIVE_FILE). Every other waiver shape is refused here, with
// real ssh-keygen signatures from throwaway keys.

let pool: Pool;
const made: string[] = [];
/** The generation marker row as the shared database had it: the suite deletes it between cases. */
let savedMarker: { id: string; applied_at: Date; report: unknown } | undefined;
let createdArchive = false;

const haveSsh = sshKeygenAvailable();
if (!haveSsh) console.warn("[schema-generation.itest] ssh-keygen not found: waiver tests SKIPPED");
const OPERATOR = "op-1";
const world = haveSsh
  ? makeSigningWorld(["approver-1", "stranger-1", OPERATOR], ["approver-1", OPERATOR])
  : undefined;
const tmpFiles: string[] = [];

beforeAll(async () => {
  pool = await migrateLoomDb({ legacy: true });
  await (await seedDomainDb()).end(); // main.ts sanity-checks the domain seed
  const stale = await pool.query("SELECT 1 FROM app.checkpoints WHERE version_hash IS NULL");
  // The suite before this one must have left the database clean (it is the contract the other
  // itest files rely on); say so plainly rather than failing the first assertion mysteriously.
  expect(stale.rowCount, "an unconverted checkpoint was left in the shared database").toBe(0);
  savedMarker = (
    await pool.query("SELECT id, applied_at, report FROM app.schema_migrations WHERE id = $1", [
      SCHEMA_GENERATION_ID,
    ])
  ).rows[0];
});
afterEach(async () => {
  for (const id of made.splice(0)) await deleteDashboard(id);
  await pool
    .query("DELETE FROM app.legacy_archive WHERE kind = 'checkpoint-archive'")
    .catch(() => {});
  await pool.query("DELETE FROM app.schema_migrations WHERE id = $1", [SCHEMA_GENERATION_ID]);
});
afterAll(async () => {
  // Leave the shared database as found: the marker comes back (X1 reads it; other files rely on it).
  if (savedMarker !== undefined)
    await pool.query(
      "INSERT INTO app.schema_migrations (id, applied_at, report) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING",
      [savedMarker.id, savedMarker.applied_at, JSON.stringify(savedMarker.report)]
    );
  if (createdArchive) await pool.query("DROP TABLE IF EXISTS app.legacy_archive");
  for (const f of tmpFiles) fs.rmSync(f, { force: true });
  await pool?.end();
});

/** A dashboard with one checkpoint as a pre-6.1 server wrote it: legacy columns only. */
async function unconverted(
  opts: { refused?: boolean } = {}
): Promise<{ dashboardId: string; checkpointId: string }> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("fixture gone");
  const manifest = structuredClone(fx.manifest);
  if (opts.refused) {
    // A literal "{{steps.zzz.output}}" argument: a real meaning shift, so the converter refuses it
    // (UNCONVERTIBLE - the only class a waiver may cover). Without it the row would convert.
    const handle = fx.layout.components.find((c) => c.opaqueHandle !== undefined)?.opaqueHandle;
    const n = manifest.nodes.find((x) => x.outputHandle === handle);
    if (n === undefined) throw new Error("fixture changed");
    n.params = { ...n.params, q: "{{steps.zzz.output}}" };
  }
  const dashboardId = await createDashboard({ ownerId: "alice", title: "Unconverted" });
  made.push(dashboardId);
  const checkpointId = `cp_gen_${dashboardId}`;
  await pool.query(
    `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest)
     VALUES ($1, $2, 0, 'generate', 'legacy', $3, $4)`,
    [
      checkpointId,
      dashboardId,
      JSON.stringify({ ...fx.layout, blueprintId: dashboardId }),
      JSON.stringify(manifest),
    ]
  );
  await pool.query(
    "UPDATE app.dashboards SET current_checkpoint_id = $2, status = 'saved' WHERE id = $1",
    [dashboardId, checkpointId]
  );
  return { dashboardId, checkpointId };
}

const marker = async () =>
  (await pool.query("SELECT id FROM app.schema_migrations WHERE id = $1", [SCHEMA_GENERATION_ID]))
    .rowCount;

// ── signed waivers ───────────────────────────────────────────────────────────
async function signedFor(
  checkpointId: string,
  over: Partial<Waiver> = {},
  by = "approver-1"
): Promise<SignedWaiver> {
  const w: Waiver = {
    kind: "checkpoint-archive",
    id: checkpointId,
    reason: "operator reviewed the row and accepts archiving it",
    signedBy: by,
    signedAt: "2026-10-11T00:00:00Z",
    contentSha256: (await waiverContentDigest(pool, "checkpoint-archive", checkpointId)) as string,
    ...over,
  };
  return signWaiver(
    w,
    (world as NonNullable<typeof world>).approvers[by] as never,
    (world as NonNullable<typeof world>).dir
  );
}
function waiveEnv(entries: SignedWaiver[], operator: string | null = "ops-9") {
  const file = path.join(
    (world as NonNullable<typeof world>).dir,
    `waivers-${Math.random().toString(36).slice(2)}.json`
  );
  fs.writeFileSync(file, JSON.stringify(entries));
  return {
    GENUI_WAIVE_FILE: file,
    ...(operator !== null && { GENUI_OPERATOR: operator }),
    GENUI_ALLOWED_SIGNERS: (world as NonNullable<typeof world>).allowedSigners,
  } as NodeJS.ProcessEnv;
}
const refusal = async (env: NodeJS.ProcessEnv) =>
  (await assertSchemaGeneration(pool, env).catch((e: unknown) => e)) as SchemaGenerationRefused;

describe("assertSchemaGeneration against the real schema", () => {
  it("starts clean without an unconverted row, and records the marker (idempotently)", async () => {
    const state = await assertSchemaGeneration(pool, {});
    expect(state).toMatchObject({ unconverted: 0 });
    expect(await marker()).toBe(1);
    await assertSchemaGeneration(pool, {}); // a second boot is a no-op write
    expect(await marker()).toBe(1);
  });

  it("refuses with an unconverted row, names it, and writes no marker", async () => {
    const { dashboardId, checkpointId } = await unconverted();
    const err = await refusal({});
    expect(err).toBeInstanceOf(SchemaGenerationRefused);
    const msg = err.message;
    expect(msg).toContain(checkpointId);
    expect(msg).toContain(dashboardId);
    expect(msg).toContain("migrate:dashboards");
    expect(msg).toContain("GENUI_WAIVE_FILE");
    expect(await marker()).toBe(0);
  });

  it("starts again once the row is converted (the documented fix)", async () => {
    const { migrateDashboards } = await import(
      "../app/store/migrations/2026-09-23-dashboards-experience"
    );
    await unconverted();
    await expect(assertSchemaGeneration(pool, {})).rejects.toBeInstanceOf(SchemaGenerationRefused);
    const report = await migrateDashboards(pool, { dryRun: false });
    expect(report.failed).toBe(0);
    expect((await assertSchemaGeneration(pool, {})).unconverted).toBe(0);
  });

  // The `no-fields` half: a checkpoint WITH a version but NO dashboard fields cannot be served.
  // Removing `OR c.fields IS NULL` from the guard's SELECT must fail this (revert-checked).
  it("a checkpoint with a version but NO fields refuses (reason no-fields), and a waiver cannot cover it", async () => {
    const dashboardId = await createDashboard({ ownerId: "alice", title: "No fields" });
    made.push(dashboardId);
    const checkpointId = `cp_nof_${dashboardId}`;
    const blob = `sha256:nofields-blob-${dashboardId}`;
    const versionHash = `sha256:nofields-ver-${dashboardId}`;
    await pool.query(
      "INSERT INTO app.content_blobs (address, bytes, size) VALUES ($1, '\\x00', 1)",
      [blob]
    );
    await pool.query(
      "INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref, refs_recorded_at) VALUES ($1, $2, $3, now())",
      [versionHash, dashboardId, blob]
    );
    await pool.query(
      `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, version_hash)
       VALUES ($1, $2, 0, 'generate', 'x', $3)`,
      [checkpointId, dashboardId, versionHash]
    );
    try {
      const err = await refusal({});
      expect(err).toBeInstanceOf(SchemaGenerationRefused);
      expect(err.state.sample).toEqual([{ checkpointId, dashboardId, reason: "no-fields" }]);
      expect(err.message).toMatch(/no dashboard fields/);
      expect(await marker()).toBe(0);
      if (haveSsh) {
        // Even a perfectly signed waiver does not cover it (fields-missing is not waivable).
        const w = await signedFor(checkpointId);
        const again = await refusal(waiveEnv([w]));
        expect(again).toBeInstanceOf(SchemaGenerationRefused);
        expect(again.state.unconverted).toBe(1);
        expect(await marker()).toBe(0);
      }
    } finally {
      await pool.query("DELETE FROM app.checkpoints WHERE id = $1", [checkpointId]);
      await pool.query("DELETE FROM app.experience_versions WHERE version_hash = $1", [
        versionHash,
      ]);
      await pool.query("DELETE FROM app.content_blobs WHERE address = $1", [blob]);
    }
  });
});

describe("a REAL X1 archive row (waiver + matching payload digest) accepts a version-less checkpoint; nothing weaker does", () => {
  beforeAll(async () => {
    const existed = (await pool.query("SELECT to_regclass('app.legacy_archive') AS t")).rows[0].t;
    await pool.query(LEGACY_ARCHIVE_DDL);
    createdArchive = existed === null;
  });

  const insert = async (
    id: string,
    over: { waiver?: unknown; sha?: string; kind?: string } = {}
  ) => {
    const payload = { checkpoints: [{ id }] };
    // the drop's own digest definition, evaluated by Postgres
    const digest = (
      await pool.query(`SELECT ${archiveDigestSql("$1::jsonb")} AS d`, [JSON.stringify(payload)])
    ).rows[0].d as string;
    return pool.query(
      `INSERT INTO app.legacy_archive (kind, subject_id, payload, payload_sha256, waiver)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        over.kind ?? "checkpoint-archive",
        id,
        JSON.stringify(payload),
        over.sha ?? digest,
        "waiver" in over
          ? JSON.stringify(over.waiver)
          : JSON.stringify({ kind: "checkpoint-archive", id, contentSha256: "0".repeat(64) }),
      ]
    );
  };

  it("counts it: boots, marker written, reported as archived", async () => {
    const { checkpointId } = await unconverted({ refused: true });
    await insert(checkpointId);
    expect(await assertSchemaGeneration(pool, {})).toMatchObject({ unconverted: 0, archived: 1 });
    expect(await marker()).toBe(1);
  });

  it("does NOT count: a null waiver, a payload that no longer matches its digest, another kind or another subject", async () => {
    const { checkpointId } = await unconverted({ refused: true });
    await insert(checkpointId, { waiver: null });
    expect((await refusal({})).state.unconverted).toBe(1);
    await pool.query("DELETE FROM app.legacy_archive");
    await insert(checkpointId, { sha: "0".repeat(64) });
    expect((await refusal({})).state.unconverted).toBe(1);
    await pool.query("DELETE FROM app.legacy_archive");
    await insert(checkpointId, { kind: "authoring-lineage-remove" });
    await insert("cp_other");
    expect((await refusal({})).state.unconverted).toBe(1);
    await pool.query("DELETE FROM app.legacy_archive");
    // A waiver that is not a checkpoint-archive waiver for THIS subject does not count either.
    for (const waiver of [
      {},
      1,
      { kind: "checkpoint-archive", id: "cp_other", contentSha256: "0".repeat(64) },
    ]) {
      await pool.query("DELETE FROM app.legacy_archive");
      await insert(checkpointId, { waiver });
      expect((await refusal({})).state.unconverted, JSON.stringify(waiver)).toBe(1);
    }
    expect((await refusal({})).state.unconverted).toBe(1);
    expect(await marker()).toBe(0);
  });
});

describe.skipIf(!haveSsh)(
  "a VALID SIGNED WAIVER supplied at boot covers an unconvertible checkpoint",
  () => {
    it("boots, writes the marker (with the waiver file's digest), and reports the row as waived", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const env = waiveEnv([await signedFor(checkpointId)]);
      const state = await assertSchemaGeneration(pool, env);
      expect(state).toMatchObject({ unconverted: 0, waived: 1, archived: 0, waiverProblems: [] });
      expect(await marker()).toBe(1);
      const report = (
        await pool.query("SELECT report FROM app.schema_migrations WHERE id = $1", [
          SCHEMA_GENERATION_ID,
        ])
      ).rows[0].report;
      expect(report).toMatchObject({ waivedCheckpoints: 1 });
      expect(report.waiverFileSha256).toMatch(/^[0-9a-f]{64}$/);
    });

    it("an UNSIGNED / unlisted-approver signature does not count", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const err = await refusal(waiveEnv([await signedFor(checkpointId, {}, "stranger-1")]));
      expect(err).toBeInstanceOf(SchemaGenerationRefused);
      expect(err.state.waiverProblems.join()).toMatch(/signature rejected/);
      expect(err.message).toContain("The waiver input was not accepted");
      expect(await marker()).toBe(0);
    });

    it("a VOID waiver (the row changed after sign-off) does not count", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const env = waiveEnv([await signedFor(checkpointId)]);
      await pool.query("UPDATE app.checkpoints SET label = 'edited after sign-off' WHERE id = $1", [
        checkpointId,
      ]);
      const err = await refusal(env);
      expect(err.state.waiverProblems.join()).toMatch(/void waiver/);
      expect(err.state.unconverted).toBe(1);
      expect(await marker()).toBe(0);
    });

    it("a waiver signed by the OPERATOR running the server does not count", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const err = await refusal(waiveEnv([await signedFor(checkpointId, {}, OPERATOR)], OPERATOR));
      expect(err.state.waiverProblems.join()).toMatch(/also the operator/);
      expect(await marker()).toBe(0);
    });

    it("a waiver of the WRONG KIND does not count", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const err = await refusal(
        waiveEnv([await signedFor(checkpointId, { kind: "authoring-lineage-remove" })])
      );
      expect(err.state.unconverted).toBe(1);
      expect(await marker()).toBe(0);
    });

    it("a STALE waiver (names a checkpoint that is not a blocker) does not cover the real one", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const err = await refusal(
        waiveEnv([await signedFor(checkpointId, { id: "cp_nope", contentSha256: "a".repeat(64) })])
      );
      expect(err.state.unconverted).toBe(1);
      expect(err.state.waiverProblems.join()).toMatch(/stale waiver/);
    });

    it("a CONVERTIBLE row is never waivable: the fix is to run the migration", async () => {
      const { checkpointId } = await unconverted(); // converts cleanly
      const err = await refusal(waiveEnv([await signedFor(checkpointId)]));
      expect(err).toBeInstanceOf(SchemaGenerationRefused);
      expect(err.state.unconverted).toBe(1);
      expect(await marker()).toBe(0);
    });

    it("a waiver file without GENUI_OPERATOR, or an unreadable one, is refused with the reason", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const noOp = await refusal(waiveEnv([await signedFor(checkpointId)], null));
      expect(noOp.state.waiverProblems.join()).toMatch(/GENUI_OPERATOR/);
      const missing = await refusal({ GENUI_WAIVE_FILE: "/nonexistent/waivers.json" });
      expect(missing.state.waiverProblems.join()).toMatch(/cannot read/);
      expect(await marker()).toBe(0);
    });

    it("only the covered row is waived: a second, unwaived row still refuses", async () => {
      const a = await unconverted({ refused: true });
      const b = await unconverted({ refused: true });
      const err = await refusal(waiveEnv([await signedFor(a.checkpointId)]));
      expect(err.state.waived).toBe(1);
      expect(err.state.sample.map((s) => s.checkpointId)).toEqual([b.checkpointId]);
      expect(err.message).not.toContain(a.checkpointId);
    });

    it("readSchemaGeneration writes nothing", async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const s = await readSchemaGeneration(pool, waiveEnv([await signedFor(checkpointId)]));
      expect(s.waived).toBe(1);
      expect(await marker()).toBe(0);
    });
  }
);

describe("the real server process", () => {
  const SERVER_DIR = path.resolve(__dirname, "..");
  const TSX = path.join(SERVER_DIR, "node_modules/.bin/tsx");
  const ORPHAN = `sha256:orphan-${Date.now().toString(36)}`;
  const ORPHAN_BLOB = `sha256:orphan-blob-${Date.now().toString(36)}`;

  /** A version of a deleted dashboard that nothing references, past the sweep's grace period. */
  async function seedOrphan(): Promise<void> {
    await pool.query(
      "INSERT INTO app.content_blobs (address, bytes, size) VALUES ($1, '\\x00', 1)",
      [ORPHAN_BLOB]
    );
    await pool.query(
      `INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref, created_at, refs_recorded_at)
       VALUES ($1, 'dash_gone_guard', $2, now() - interval '2 hours', now())`,
      [ORPHAN, ORPHAN_BLOB]
    );
  }
  const orphanExists = async () =>
    ((await pool.query("SELECT 1 FROM app.content_blobs WHERE address = $1", [ORPHAN_BLOB]))
      .rowCount ?? 0) > 0;
  afterEach(async () => {
    await pool.query("DELETE FROM app.experience_versions WHERE version_hash = $1", [ORPHAN]);
    await pool.query("DELETE FROM app.content_blobs WHERE address = $1", [ORPHAN_BLOB]);
  });

  const boot = (extraEnv: NodeJS.ProcessEnv = {}) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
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
            ...extraEnv,
          },
          timeout: 90_000,
        },
        (_err, stdout, stderr) => resolve({ code: child.exitCode, out: `${stdout}\n${stderr}` })
      );
    });

  it("exits 1 with the fix when an unconverted checkpoint exists, before listening on anything, and before the retention sweep", async () => {
    const { checkpointId } = await unconverted();
    await seedOrphan();
    const result = await boot();
    expect(result.code).toBe(1);
    expect(result.out).toContain("REFUSING TO START");
    expect(result.out).toContain(checkpointId);
    expect(result.out).toContain("migrate:dashboards");
    expect(result.out).not.toMatch(/HTTP server|listening on/i);
    expect(await marker()).toBe(0);
    // The sweep deletes blobs: a refused start must not have run it (the guard precedes it).
    expect(await orphanExists()).toBe(true);
  }, 120_000);

  it.skipIf(!haveSsh)(
    "an unsigned waiver does not rescue the start: exit 1, the reason printed",
    async () => {
      const { checkpointId } = await unconverted({ refused: true });
      const env = waiveEnv([await signedFor(checkpointId, {}, "stranger-1")]);
      const result = await boot(env as NodeJS.ProcessEnv);
      expect(result.code).toBe(1);
      expect(result.out).toContain("The waiver input was not accepted");
      expect(result.out).toMatch(/signature rejected/);
      expect(await marker()).toBe(0);
    },
    120_000
  );

  it.skipIf(!haveSsh)(
    "a valid signed waiver boots the REAL server, writes the marker, serves the row as 410 archived, and the sweep then runs",
    async () => {
      const { dashboardId, checkpointId } = await unconverted({ refused: true });
      await seedOrphan();
      const env = waiveEnv([await signedFor(checkpointId)]);
      const saved = {
        f: process.env.GENUI_WAIVE_FILE,
        o: process.env.GENUI_OPERATOR,
        a: process.env.GENUI_ALLOWED_SIGNERS,
      };
      Object.assign(process.env, env);
      let server: Awaited<ReturnType<typeof startTestServer>> | undefined;
      try {
        server = await startTestServer();
        expect(await marker()).toBe(1);
        expect(await orphanExists()).toBe(false); // the control: past the guard, the sweep DID run
        const alice = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));
        const { token } = await alice.json<{ token: string }>(
          "POST",
          `/api/dashboards/${dashboardId}/share`,
          { mode: "live", access: "review" }
        );
        const res = await fetch(`${server.baseUrl}/api/shared/${token}`, {
          headers: { authorization: `Bearer ${await login(server.baseUrl, "bob")}` },
        });
        expect(res.status).toBe(410);
        expect(await res.json()).toMatchObject({ archived: true });
      } finally {
        await server?.close();
        for (const [k, v] of [
          ["GENUI_WAIVE_FILE", saved.f],
          ["GENUI_OPERATOR", saved.o],
          ["GENUI_ALLOWED_SIGNERS", saved.a],
        ] as const)
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
      }
    },
    120_000
  );
});
