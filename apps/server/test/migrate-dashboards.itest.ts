import * as fs from "node:fs";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { unregisterUserWidget, widgetEntryFor } from "../app/compose/catalogue";
import { legacyFixtures } from "../app/experience/fixtures.test-support";
import type { PlanManifest } from "../app/planner/plan";
import { PgContentStore } from "../app/store/content";
import { createDashboard, getCheckpoint, getHead } from "../app/store/dashboards";
import { experienceBlobs, getVersion } from "../app/store/experiences";
import {
  MIGRATION_ID,
  MIGRATION_LOCK_KEY,
  MigrationLockedError,
  type MigrationReport,
  type RowReport,
  migrateDashboards,
} from "../app/store/migrations/2026-09-23-dashboards-experience";
import { MigrationLockLostError } from "../app/store/migrations/2026-09-23-dashboards-experience";
import { redactTarget, runMigrationCli } from "../app/store/migrations/cli";
import type { LegacyPublicLayoutSchema } from "../app/store/migrations/legacy/layout";
import {
  LEGACY_ROW_COLUMNS,
  type LegacyRow,
  convertLegacyRow,
  intentForDashboard,
  persistConversion,
} from "../app/store/migrations/legacy/legacyConversion";
import { scripts } from "../app/wiring";
import { migrateLoomDb, resetAppTables } from "./db";

// Part G1 (spec §3.8) against Postgres: the dashboards → Experience migration.

// Fault injection at the two seams the migration shares with the dashboard path. Real code runs
// unless a test arms a fault; every fault is disarmed in afterEach.
const faults = vi.hoisted(() => ({
  /** convertLegacyRow throws for this checkpoint id (a transient failure). */
  throwOn: undefined as string | undefined,
  /** Mutates every successful conversion (a doctored Experience that no longer matches its row). */
  doctor: undefined as
    | ((c: { experience: import("@loom-ui/core").Experience }) => void)
    | undefined,
  /** Runs once, right before persistConversion for the row it names (a concurrent writer). */
  before: undefined as { id: string; run: () => Promise<void> } | undefined,
}));
vi.mock("../app/store/migrations/legacy/legacyConversion", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../app/store/migrations/legacy/legacyConversion")>();
  return {
    ...real,
    convertLegacyRow: (...args: Parameters<typeof real.convertLegacyRow>) => {
      if (faults.throwOn === args[0].id) throw new Error("injected: deadlock detected");
      const c = real.convertLegacyRow(...args);
      if (c.ok) faults.doctor?.(c);
      return c;
    },
    persistConversion: async (...args: Parameters<typeof real.persistConversion>) => {
      const hook = faults.before;
      if (hook !== undefined && hook.id === args[1].id) {
        faults.before = undefined;
        await hook.run();
      }
      return real.persistConversion(...args);
    },
  };
});

let pool: Pool;
beforeAll(async () => {
  pool = await migrateLoomDb({ legacy: true });
  await resetAppTables(pool);
  const durable = new PgContentStore(pool);
  experienceBlobs.attach(durable);
  scripts.attach(durable);
}, 90_000);
afterAll(async () => {
  // This suite leaves legacy (unconverted) rows behind by design; the dashboard boot guard (6.3 D1b)
  // refuses to start on any, and the dev/e2e databases are this same one - so leave it clean.
  if (pool !== undefined) await resetAppTables(pool);
  await pool?.end();
});
afterEach(() => {
  faults.throwOn = undefined;
  faults.before = undefined;
  faults.doctor = undefined;
});

/** One legacy checkpoint row exactly as a pre-6.1 server wrote it: legacy columns only. `saveCheckpoint`
 * writes no legacy column any more (6.3 D1b), so a legacy row is inserted directly. */
async function legacyCheckpoint(
  dashboardId: string,
  seq: number,
  kind: string,
  label: string,
  layout: LegacyPublicLayoutSchema,
  manifest: PlanManifest,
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

/**
 * Convert ONE legacy row ahead of the batch, exactly as the migration converts it (the stored
 * parent hash is cited, the same `convertLegacyRow` + `persistConversion`). This stands in for the
 * lazy dashboard path that used to do it on a head's first write (`ensureExperience`, deleted in
 * 6.3 D1b): the "a parent was converted BEFORE the run" setups still need a converted parent.
 */
async function convertAhead(checkpointId: string): Promise<string | undefined> {
  const { rows } = await pool.query<LegacyRow & { parent_hash: string | null }>(
    `SELECT ${LEGACY_ROW_COLUMNS}, p.version_hash AS parent_hash
       FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id
       LEFT JOIN app.checkpoints p ON p.id = c.parent_checkpoint_id
      WHERE c.id = $1`,
    [checkpointId]
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  const conversion = convertLegacyRow(
    row,
    await intentForDashboard(pool, row.dashboard_id, row.public_layout.title),
    row.parent_hash ?? undefined
  );
  if (!conversion.ok) return undefined;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await persistConversion(client, row, conversion);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
  return conversion.experience.versionHash;
}

/** A legacy dashboard: a generate then a visual edit that moves the first widget. */
async function legacyDashboard(
  fx: { ownerId: string; layout: LegacyPublicLayoutSchema; manifest: PlanManifest },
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

type Spec = {
  kind: string;
  label: string;
  /** Index (into the specs) of the parent checkpoint, or null. */
  parent: number | null;
  layout?: LegacyPublicLayoutSchema;
  manifest?: PlanManifest;
  editorLabel?: string | null;
};

/** A legacy dashboard with an arbitrary checkpoint DAG (seq = index). Defaults to the fixture's own layout. */
async function legacyChain(
  fx: { ownerId: string; layout: LegacyPublicLayoutSchema; manifest: PlanManifest },
  specs: Spec[]
): Promise<{ id: string; cps: string[] }> {
  const title =
    typeof fx.layout.title === "string" ? fx.layout.title : fx.layout.title.defaultMessage;
  const id = await createDashboard({ ownerId: fx.ownerId, title });
  const cps: string[] = [];
  for (const [i, sp] of specs.entries())
    cps.push(
      await legacyCheckpoint(
        id,
        i,
        sp.kind,
        sp.label,
        sp.layout ?? fx.layout,
        sp.manifest ?? fx.manifest,
        sp.parent === null ? null : (cps[sp.parent] as string),
        sp.editorLabel ?? null
      )
    );
  return { id, cps };
}

const moved = (l: LegacyPublicLayoutSchema): LegacyPublicLayoutSchema => ({
  ...l,
  components: l.components.map((c, i) =>
    i === 0 ? { ...c, position: { ...c.position, y: c.position.y + 10 } } : c
  ),
});
const GHV: Spec[] = [
  { kind: "generate", label: "the prompt", parent: null },
  { kind: "visual", label: "h", parent: 0 },
  { kind: "variant", label: "x", parent: 1 }, // a detached variant: parent H, not the previous head
];

async function versionHashOf(cp: string): Promise<string | undefined> {
  return (await getCheckpoint(cp))?.versionHash ?? undefined;
}
/** Versions no checkpoint references: nothing sweeps them, so a run must never leave one. */
async function unreferencedVersions(): Promise<number> {
  return (
    await pool.query(
      "SELECT count(*)::int AS n FROM app.experience_versions v WHERE NOT EXISTS (SELECT 1 FROM app.checkpoints c WHERE c.version_hash = v.version_hash)"
    )
  ).rows[0].n;
}
const rowOf = (r: MigrationReport, cp: string): RowReport => {
  const row = r.rows.find((x) => x.checkpointId === cp);
  if (row === undefined) throw new Error(`no report row for ${cp}`);
  return row;
};
const codes = (r: RowReport) => r.findings.map((f) => f.code);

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
    expect(dry.rows.filter((r) => r.status === "not-dual-writable")).toEqual([]);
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
    // The live runs left refused rows behind (failed > 0): NOT recorded as applied.
    expect(rows).toHaveLength(0);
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
    expect(lines.join("\n")).toMatch(/DRY RUN: scanned 2, would convert 0, skipped 0, failed 2/);
    const report = JSON.parse((await import("node:fs")).readFileSync(out, "utf8"));
    expect(report.failed).toBe(2);
    (await import("node:fs")).unlinkSync(out);
    expect((await getCheckpoint(c.gen))?.versionHash).toBeUndefined();
  });

  // ── P1-1: a skipped row must not poison its children's lineage ───────────────────────────
  it("a row the dashboard path converts mid-run is skipped: its children parent on the hash the row ACTUALLY has, and no unreferenced version is left", async () => {
    await resetAppTables(pool);
    // views-and-static reads no scripts, so the concurrent writer below shares no blob with the
    // migration's open transaction (a shared content-addressed blob would block the writer).
    const fx = await fixture("views-and-static");
    const d = await legacyChain(fx, GHV);
    const [g, h, x] = d.cps as [string, string, string];
    // The dashboard path converts H (under a different intent, so a different hash) after the
    // migration has read it and before the migration persists it.
    faults.before = {
      id: h,
      run: async () => {
        const real = await vi.importActual<
          typeof import("../app/store/migrations/legacy/legacyConversion")
        >("../app/store/migrations/legacy/legacyConversion");
        const { rows } = await pool.query(
          `SELECT ${real.LEGACY_ROW_COLUMNS} FROM app.checkpoints c JOIN app.dashboards d ON d.id = c.dashboard_id WHERE c.id = $1`,
          [h]
        );
        const c = real.convertLegacyRow(
          rows[0],
          { objective: "someone else", source: "user" },
          undefined
        );
        if (!c.ok) throw new Error(`fixture does not convert: ${JSON.stringify(c.findings)}`);
        expect(await real.persistConversion(pool, rows[0], c)).toBe(true);
      },
    };
    const live = await migrateDashboards(pool, { dryRun: false });
    const hHash = await versionHashOf(h);
    expect(hHash).toMatch(/^sha256:/);
    expect((await getVersion(hHash as string)).intent.objective).toBe("someone else"); // the concurrent writer's
    const hRow = rowOf(live, h);
    expect(hRow.status).toBe("skipped");
    expect(hRow.skipReason).toBe("concurrent");
    expect(hRow.versionHash).toBe(hHash); // the report says what the row REALLY has
    expect(live.skipped).toBe(1);
    expect(live.converted).toBe(2);
    // X is parented on H's ACTUAL hash, not on the migration's re-derived one.
    expect((await getVersion((await versionHashOf(x)) as string)).parents).toEqual([hHash]);
    expect((await getVersion((await versionHashOf(g)) as string)).parents).toEqual([]);
    expect(await unreferencedVersions()).toBe(0);
    expect(live.failed).toBe(0);
  });

  it("a parent converted BEFORE the run is read, never re-derived", async () => {
    await resetAppTables(pool);
    const fx = await fixture("offline-plan");
    const d = await legacyChain(fx, GHV);
    const [g, h, x] = d.cps as [string, string, string];
    // H is converted ahead of the run (G is still legacy, so H has no version parent).
    const hHash = (await convertAhead(h)) as string;
    expect(hHash).toMatch(/^sha256:/);
    const live = await migrateDashboards(pool, { dryRun: false });
    expect(live.scanned).toBe(2); // G and X; H is already converted
    expect(live.converted).toBe(2);
    expect(await versionHashOf(h)).toBe(hHash); // untouched
    expect((await getVersion((await versionHashOf(x)) as string)).parents).toEqual([hHash]);
    expect(rowOf(live, x).parentUnconverted).toBeUndefined();
    expect((await getVersion(hHash)).parents).toEqual([]);
    expect(await versionHashOf(g)).toMatch(/^sha256:/);
    expect(await unreferencedVersions()).toBe(0);
  });

  // ── 6.3 V1: the reverse check is LIFTED, but only where content identity is proven ────────
  describe("a row the legacy columns cannot carry back: converts when (and only when) its reverse finding is liftable AND identical", () => {
    async function sharedHandleMismatch() {
      // Two components of DIFFERENT types bind one opaqueHandle (legacy has one manifest node per handle).
      const fx = await fixture("offline-plan");
      const layout = structuredClone(fx.layout);
      const manifest = structuredClone(fx.manifest);
      const comps = layout.components.filter((c) => c.opaqueHandle !== undefined);
      const a = comps[0] as (typeof comps)[number];
      const b = comps.find((c) => c.type !== a.type) as (typeof comps)[number];
      manifest.nodes = manifest.nodes.filter((n) => n.outputHandle !== b.opaqueHandle);
      b.opaqueHandle = a.opaqueHandle;
      return { fx, layout, manifest };
    }
    async function typeDiffersFromNode() {
      // A component whose type differs from its node's componentType: forward converts, the
      // Named reshaper has no legacy form.
      const fx = await fixture("offline-plan");
      const layout = structuredClone(fx.layout);
      const c = layout.components.find((x) => x.id === "revenue_summary");
      if (c === undefined) throw new Error("fixture changed");
      c.type = "data_table";
      return { fx, layout, manifest: fx.manifest };
    }
    async function literalStepTemplate() {
      // A literal "{{steps.zzz.output}}" argument: legacy passed it to the tool verbatim, the
      // Experience would RESOLVE it. A real meaning shift - NOT liftable.
      const fx = await fixture("offline-plan");
      const manifest = structuredClone(fx.manifest);
      const handle = fx.layout.components.find((c) => c.opaqueHandle !== undefined)?.opaqueHandle;
      const n = manifest.nodes.find((x) => x.outputHandle === handle);
      if (n === undefined) throw new Error("fixture changed");
      n.params = { ...n.params, q: "{{steps.zzz.output}}" };
      return { fx, layout: fx.layout, manifest };
    }

    for (const [code, build] of [
      ["shared-handle-type-mismatch", sharedHandleMismatch],
      ["unprojectable-reshaper", typeDiffersFromNode],
    ] as const) {
      it(`${code}: converts (dry run predicts the live hash), the lifted finding is reported, exit 0, --verify true afterwards`, async () => {
        await resetAppTables(pool);
        const { fx, layout, manifest } = await build();
        const d = await legacyChain(fx, [
          { kind: "generate", label: "p", parent: null, layout, manifest },
        ]);
        const cp = d.cps[0] as string;
        const dry = await migrateDashboards(pool, { dryRun: true });
        const row = rowOf(dry, cp);
        expect(row.status).toBe("would-convert");
        expect(codes(row)).toContain(code);
        expect(row.findings.find((f) => f.code === code)?.severity).toBe("warn");
        expect(dry.failed).toBe(0);
        expect(dry.notDualWritable).toBe(0);
        expect(await versionHashOf(cp)).toBeUndefined(); // a dry run writes nothing

        const url = pool.options.connectionString as string;
        const lines: string[] = [];
        expect(
          await runMigrationCli(["--confirm-live", "--database-url", url], {}, (l) => lines.push(l))
        ).toBe(0);
        const hash = await versionHashOf(cp);
        expect(hash).toBe(row.versionHash);
        expect(await unreferencedVersions()).toBe(0);
        expect(
          await (await import("../app/store/migrations/snapshot")).inSnapshot(
            pool,
            (await import("../app/store/migrations/dashboardsVerify")).verifyDashboards
          )
        ).toMatchObject({
          recorded: true,
          unconverted: [],
          convertedAll: true,
        });
      });
    }

    it("a liftable code does not lift a row that is NOT identical (identity-unproven refuses it; nothing is written)", async () => {
      await resetAppTables(pool);
      const { fx, layout, manifest } = await typeDiffersFromNode();
      const d = await legacyChain(fx, [
        { kind: "generate", label: "p", parent: null, layout, manifest },
      ]);
      const cp = d.cps[0] as string;
      // Doctor the conversion so the Experience no longer matches the row.
      faults.doctor = (c) => {
        const handle = Object.keys(c.experience.providers)[0] as string;
        const g = c.experience.providers[handle]?.executionGraph;
        (g?.[g.length - 1] as { toolName: string }).toolName = "some.other_tool";
      };
      try {
        const live = await migrateDashboards(pool, { dryRun: false });
        const row = rowOf(live, cp);
        expect(row.status).toBe("refused");
        expect(codes(row)).toContain("identity-unproven");
        expect(live.failed).toBe(1);
        expect(await versionHashOf(cp)).toBeUndefined();
        expect(await unreferencedVersions()).toBe(0);
      } finally {
        faults.doctor = undefined;
      }
    });

    it("an UNLISTED blocking reverse finding keeps the row legacy: refused, named, exit 1, nothing written", async () => {
      await resetAppTables(pool);
      const { fx, layout, manifest } = await literalStepTemplate();
      const d = await legacyChain(fx, [
        { kind: "generate", label: "p", parent: null, layout, manifest },
      ]);
      const cp = d.cps[0] as string;
      const dry = await migrateDashboards(pool, { dryRun: true });
      const row = rowOf(dry, cp);
      expect(row.status).toBe("refused");
      expect(codes(row)).toContain("unprojectable-template");
      expect(dry.failed).toBe(1);
      expect(
        await runMigrationCli(
          ["--confirm-live"],
          { DATABASE_URL_LOOM: pool.options.connectionString },
          () => {}
        )
      ).toBe(1);
      expect(await versionHashOf(cp)).toBeUndefined();
      expect(await unreferencedVersions()).toBe(0);
      // --verify names it, from the live table, with the reason; exit 1
      const url = pool.options.connectionString as string;
      const lines: string[] = [];
      expect(
        await runMigrationCli(["--verify", "--database-url", url], {}, (l) => lines.push(l))
      ).toBe(1);
      expect(lines.join("\n")).toMatch(new RegExp(`${cp}: .*unprojectable-template`));
      expect(lines.join("\n")).toMatch(/convertedAll: false/);
    });
  });

  describe("--verify", () => {
    it("is READ-ONLY, derives the unconverted set from the live table, and says convertible-not-migrated for a row a run would convert", async () => {
      await resetAppTables(pool);
      const fx = await fixture("offline-plan");
      const d = await legacyChain(fx, GHV);
      const url = pool.options.connectionString as string;
      const before = (
        await pool.query(
          "SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS d FROM app.checkpoints t"
        )
      ).rows[0].d;
      const lines: string[] = [];
      expect(
        await runMigrationCli(["--verify", "--database-url", url], {}, (l) => lines.push(l))
      ).toBe(1);
      const out = lines.join("\n");
      for (const cp of d.cps) expect(out).toContain(`${cp}: convertible-not-migrated`);
      expect(out).toMatch(/VERIFY: recorded false/);
      expect(
        (
          await pool.query(
            "SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS d FROM app.checkpoints t"
          )
        ).rows[0].d
      ).toBe(before);
      expect(
        (await pool.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])).rows
      ).toHaveLength(0);
      // after the live run it is true, and exit 0
      expect(await runMigrationCli(["--confirm-live", "--database-url", url], {}, () => {})).toBe(
        0
      );
      const after: string[] = [];
      expect(
        await runMigrationCli(["--verify", "--database-url", url], {}, (l) => after.push(l))
      ).toBe(0);
      expect(after.join("\n")).toMatch(/convertedAll: true/);
    });
    it("stands alone: combining it with a writing mode is refused (exit 2)", async () => {
      const lines: string[] = [];
      expect(await runMigrationCli(["--verify", "--confirm-live"], {}, (l) => lines.push(l))).toBe(
        2
      );
      expect(lines.join()).toMatch(/stands alone/);
    });
  });

  // ── P1-3: the CLI/migration loads user-registered widgets itself ─────────────────────────
  it("user-registered widgets: the migration loads the registry from its own pool (a fresh process has it empty)", async () => {
    await resetAppTables(pool);
    await pool.query(
      "INSERT INTO app.users (id, name, allowed_regions) VALUES ('carol', 'Carol', ARRAY['NA']) ON CONFLICT DO NOTHING"
    );
    const fx = await fixture("user-component-inline-data"); // registers kpi_badge for carol as a side effect
    const d = await legacyChain(fx, [{ kind: "generate", label: "badges", parent: null }]);
    const cp = d.cps[0] as string;
    const emptyRegistry = () => {
      // What a CLI process starts with: no user widgets in memory.
      unregisterUserWidget("carol", "kpi_badge");
      expect(widgetEntryFor("carol", "kpi_badge")).toBeUndefined();
    };
    // Widget not stored: the row is refused (unknown-type) — the registry is what decides.
    emptyRegistry();
    const refused = await migrateDashboards(pool, { dryRun: true });
    expect(rowOf(refused, cp).status).toBe("refused");
    expect(codes(rowOf(refused, cp))).toContain("unknown-type");

    await pool.query(
      "INSERT INTO app.user_components (id, owner_id, type, definition) VALUES ('uc_carol_badge', 'carol', 'kpi_badge', $1)",
      [
        JSON.stringify({
          type: "kpi_badge",
          goodFor: "a badge",
          dataShape: "",
          defaultSize: { w: 3, h: 2 },
          render: { kind: "declarative", view: { nodes: [{ id: "root", component: "Text" }] } },
        }),
      ]
    );
    emptyRegistry();
    const live = await migrateDashboards(pool, { dryRun: false });
    expect(live.failed).toBe(0);
    expect(rowOf(live, cp).status).toBe("converted");
    expect(await versionHashOf(cp)).toMatch(/^sha256:/);
    unregisterUserWidget("carol", "kpi_badge");
  });

  // ── P2-1/P2-2: one transaction per dashboard; thrown vs refused ──────────────────────────
  it("a THROWN failure in a middle row rolls the whole dashboard back and is reported; a re-run converts it in order", async () => {
    await resetAppTables(pool);
    const fx = await fixture("offline-plan");
    const d = await legacyChain(fx, GHV);
    const other = await legacyChain(await fixture("dangling-dependency"), [
      { kind: "generate", label: "ok", parent: null },
    ]);
    const [g, h, x] = d.cps as [string, string, string];
    faults.throwOn = h;
    const first = await migrateDashboards(pool, { dryRun: false });
    expect(rowOf(first, g).status).toBe("rolled-back"); // converted, then undone with its dashboard
    expect(rowOf(first, g).converted).toBe(false);
    expect(rowOf(first, h).status).toBe("failed");
    expect(codes(rowOf(first, h))).toEqual(["convert-threw"]);
    expect(rowOf(first, x).status).toBe("not-attempted");
    expect(first.converted).toBe(1); // only the OTHER dashboard, which is its own transaction
    expect(first.failed).toBe(1);
    expect(first.rolledBack).toBe(1);
    for (const cp of d.cps) expect(await versionHashOf(cp)).toBeUndefined();
    expect(await versionHashOf(other.cps[0] as string)).toMatch(/^sha256:/);
    expect(await unreferencedVersions()).toBe(0);

    faults.throwOn = undefined;
    const second = await migrateDashboards(pool, { dryRun: false });
    expect(second.scanned).toBe(3);
    expect(second.converted).toBe(3);
    expect(second.failed).toBe(0);
    const hg = (await versionHashOf(g)) as string;
    const hh = (await versionHashOf(h)) as string;
    const hx = (await versionHashOf(x)) as string;
    expect((await getVersion(hg)).parents).toEqual([]);
    expect((await getVersion(hh)).parents).toEqual([hg]); // the right chain, in order
    expect((await getVersion(hx)).parents).toEqual([hh]);
  });

  it("a REFUSED middle row stays legacy; its children convert without the parent, are flagged, and a re-run does not re-parent them", async () => {
    await resetAppTables(pool);
    const fx = await fixture("offline-plan");
    const unpinned = await fixture("unpinned-tool");
    const d = await legacyChain(fx, [
      { kind: "generate", label: "p", parent: null },
      {
        kind: "visual",
        label: "h",
        parent: 0,
        layout: unpinned.layout,
        manifest: unpinned.manifest,
      },
      { kind: "visual", label: "x", parent: 1, layout: moved(fx.layout) },
    ]);
    const [g, h, x] = d.cps as [string, string, string];
    const live = await migrateDashboards(pool, { dryRun: false });
    expect(rowOf(live, g).status).toBe("converted");
    expect(rowOf(live, h).status).toBe("refused");
    expect(rowOf(live, x).status).toBe("converted");
    expect(rowOf(live, x).parentUnconverted).toBe(true);
    expect(rowOf(live, g).parentUnconverted).toBeUndefined();
    expect(live.parentUnconverted).toBe(1);
    expect(live.failed).toBe(1);
    const hx = (await versionHashOf(x)) as string;
    expect((await getVersion(hx)).parents).toEqual([]);
    const again = await migrateDashboards(pool, { dryRun: false });
    expect(again.scanned).toBe(1); // only H
    expect(await versionHashOf(x)).toBe(hx); // NOT re-parented
    expect((await getVersion(hx)).parents).toEqual([]);
  });

  it("a row with a null public_layout fails on its own (thrown, that dashboard rolled back) and does not abort the run", async () => {
    await resetAppTables(pool);
    const fx = await fixture("offline-plan");
    const bad = await legacyChain(fx, [{ kind: "generate", label: "p", parent: null }]);
    await pool.query("UPDATE app.checkpoints SET public_layout = 'null'::jsonb WHERE id = $1", [
      bad.cps[0],
    ]);
    const good = await legacyChain(await fixture("dangling-dependency"), [
      { kind: "generate", label: "ok", parent: null },
    ]);
    const live = await migrateDashboards(pool, { dryRun: false });
    expect(rowOf(live, bad.cps[0] as string).status).toBe("failed");
    expect(codes(rowOf(live, bad.cps[0] as string))).toEqual(["convert-threw"]);
    expect(rowOf(live, good.cps[0] as string).status).toBe("converted");
  });

  it("a dashboard deleted mid-run is reported skipped (deleted), not failed", async () => {
    await resetAppTables(pool);
    const fx = await fixture("views-and-static");
    const d = await legacyChain(fx, GHV);
    const [g, h, x] = d.cps as [string, string, string];
    // Deleted after the migration read the rows, before it persists the first one.
    faults.before = {
      id: g,
      run: async () => {
        await pool.query("DELETE FROM app.dashboards WHERE id = $1", [d.id]);
      },
    };
    const live = await migrateDashboards(pool, { dryRun: false });
    for (const cp of [g, h, x]) {
      expect(rowOf(live, cp).status).toBe("skipped");
      expect(rowOf(live, cp).skipReason).toBe("deleted");
    }
    expect(live.failed).toBe(0);
    expect(live.skipped).toBe(3);
    expect(await unreferencedVersions()).toBe(0);
  });

  // ── P3: intent parity between converting a row ahead of the run and in it ────────────────
  it("no generate row (a fork): each row's intent is its OWN title, and every hash equals converting the row ahead of the run", async () => {
    await resetAppTables(pool);
    const fx = await fixture("offline-plan");
    const titled = (t: string): LegacyPublicLayoutSchema => ({ ...fx.layout, title: t });
    const d = await legacyChain(fx, [
      { kind: "fork", label: "forked", parent: null, layout: titled("Alpha") },
      { kind: "visual", label: "renamed", parent: 0, layout: moved(titled("Beta")) },
    ]);
    const [c0, c1] = d.cps as [string, string];
    // What converting the two rows one by one, in order, makes of them.
    const lazy0 = (await convertAhead(c0)) as string;
    const lazy1 = (await convertAhead(c1)) as string;
    expect((await getVersion(lazy0)).intent.objective).toBe("Alpha");
    expect((await getVersion(lazy1)).intent.objective).toBe("Beta");
    // Back to legacy, then the migration.
    await pool.query(
      "UPDATE app.checkpoints SET version_hash = NULL, fields = NULL WHERE dashboard_id = $1",
      [d.id]
    );
    const live = await migrateDashboards(pool, { dryRun: false });
    expect(live.converted).toBe(2);
    expect(await versionHashOf(c0)).toBe(lazy0);
    expect(await versionHashOf(c1)).toBe(lazy1);
  });

  // ── P3: one run at a time ────────────────────────────────────────────────────────────────
  it("a second run is refused while another holds the advisory lock (CLI exit 2), and runs once it is released", async () => {
    await resetAppTables(pool);
    await legacyChain(await fixture("offline-plan"), [
      { kind: "generate", label: "p", parent: null },
    ]);
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
      await expect(migrateDashboards(pool, { dryRun: false })).rejects.toBeInstanceOf(
        MigrationLockedError
      );
      const lines: string[] = [];
      const url = pool.options.connectionString as string;
      expect(
        await runMigrationCli(["--confirm-live", "--database-url", url], {}, (l) => lines.push(l))
      ).toBe(2);
      expect(lines.join("\n")).toMatch(/another run holds the migration advisory lock/);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS n FROM app.checkpoints WHERE version_hash IS NOT NULL"
          )
        ).rows[0].n
      ).toBe(0);
    } finally {
      await holder.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]);
      holder.release();
    }
    const ok = await migrateDashboards(pool, { dryRun: false });
    expect(ok.converted).toBe(1);
    // ...and the lock is released after a run: another one is not refused.
    await migrateDashboards(pool, { dryRun: true });
  });

  // ── P2-3: memory — dashboards are paged by keyset ────────────────────────────────────────
  it("paging by keyset visits every dashboard once (page size 1); scanned is the sum of rows read", async () => {
    await resetAppTables(pool);
    for (let i = 0; i < 3; i++) await legacyDashboard(await fixture("offline-plan"), `p${i}`);
    await legacyDashboard(await fixture("unpinned-tool"), "refused");
    const progress: [number, number][] = [];
    const live = await migrateDashboards(pool, {
      dryRun: false,
      batchSize: 1,
      onProgress: (d, t) => progress.push([d, t]),
    });
    expect(live.scanned).toBe(8);
    expect(live.converted).toBe(6);
    expect(live.failed).toBe(2);
    expect(progress.at(-1)).toEqual([8, 8]);
  });

  // ── P2-4: CLI target selection ───────────────────────────────────────────────────────────
  describe("CLI operator safety", () => {
    const never = (async () => {
      throw new Error("must not run");
    }) as unknown as typeof migrateDashboards;
    const env = { DATABASE_URL_LOOM: "postgres://u:envpass@envhost:5432/envdb" };

    it("rejects a missing, empty, or --prefixed value for --database-url / --report (never falls back to the env)", async () => {
      for (const argv of [
        ["--dry-run", "--database-url"],
        ["--dry-run", "--database-url", ""],
        ["--dry-run", "--database-url", "--report", "x.json"],
        ["--dry-run", "--report"],
        ["--dry-run", "--report", ""],
        ["--confirm-live", "--report", "--dry-run"],
      ]) {
        const lines: string[] = [];
        expect(await runMigrationCli(argv, env, (l) => lines.push(l), never)).toBe(2);
        expect(lines.join("\n")).toMatch(/needs a value/);
      }
    });

    it("echoes the redacted target and where it came from — never the password", async () => {
      const fake = (async () => {
        throw new Error("stop");
      }) as unknown as typeof migrateDashboards;
      const seen: string[] = [];
      await runMigrationCli(["--dry-run"], env, (l) => seen.push(l), fake);
      const out = seen.join("\n");
      expect(out).toContain("envhost:5432/envdb");
      expect(out).toContain("from DATABASE_URL_LOOM");
      expect(out).not.toContain("envpass");
      const seen2: string[] = [];
      await runMigrationCli(
        ["--dry-run", "--database-url", "postgres://me:s3cret@flaghost:6543/flagdb"],
        env,
        (l) => seen2.push(l),
        fake
      );
      const out2 = seen2.join("\n");
      expect(out2).toContain("flaghost:6543/flagdb");
      expect(out2).toContain("from --database-url");
      expect(out2).not.toContain("s3cret");
      expect(out2).not.toContain("envhost");
      expect(redactTarget("postgres://a:b@h/db")).toBe("h:5432/db");
    });

    it("an unwritable --report is refused BEFORE the run starts", async () => {
      const lines: string[] = [];
      const code = await runMigrationCli(
        ["--confirm-live", "--report", "/nonexistent-dir-genui/x.json"],
        env,
        (l) => lines.push(l),
        never
      );
      expect(code).toBe(2);
      expect(lines.join("\n")).toMatch(/not writable/);
    });

    it("a crash mid-run still leaves the partial report", async () => {
      const out = `${process.env.TMPDIR ?? "/tmp"}/genui-migrate-partial-${process.pid}.json`;
      const partial = {
        id: MIGRATION_ID,
        dryRun: false,
        scanned: 3,
        converted: 3,
        rows: [],
      } as unknown as MigrationReport;
      const crashing = (async (_p: unknown, o: { onReport?: (r: MigrationReport) => void }) => {
        o.onReport?.(partial);
        throw new Error("connection terminated");
      }) as unknown as typeof migrateDashboards;
      const lines: string[] = [];
      expect(
        await runMigrationCli(
          ["--confirm-live", "--report", out],
          env,
          (l) => lines.push(l),
          crashing
        )
      ).toBe(1);
      const written = JSON.parse(fs.readFileSync(out, "utf8"));
      fs.unlinkSync(out);
      expect(written.converted).toBe(3);
      expect(written.partial).toBe(true);
      expect(written.aborted).toBe(true);
      expect(written.error).toMatch(/connection terminated/);
      expect(lines.join("\n")).toMatch(/run aborted: connection terminated/);
    });

    it("the LIVE summary includes skipped", async () => {
      await resetAppTables(pool);
      await legacyDashboard(await fixture("offline-plan"), "p");
      const lines: string[] = [];
      const url = pool.options.connectionString as string;
      expect(
        await runMigrationCli(["--confirm-live", "--database-url", url], {}, (l) => lines.push(l))
      ).toBe(0);
      expect(lines.join("\n")).toMatch(/LIVE: scanned 2, converted 2, skipped 0, failed 0/);
    });

    // ── round 2: argument strictness ───────────────────────────────────────────────────
    it("rejects unknown arguments: the `=` form, a typo flag, a stray positional (exit 2, nothing runs, env not used)", async () => {
      for (const [argv, re] of [
        [["--dry-run", "--database-url=postgres://prod/db"], /--database-url=.*--database-url URL/],
        [["--dry-run", "--report=out.json"], /--report=.*--report/],
        [["--dry-run", "--databse-url", "postgres://prod/db"], /unknown argument: --databse-url/],
        [["--dry-run", "stray"], /unknown argument: stray/],
        [["--confirm-live", "--dry-run"], /not both/],
        [["--dry-run", "--report", "a.json", "--report", "b.json"], /given twice/],
      ] as [string[], RegExp][]) {
        const lines: string[] = [];
        expect(await runMigrationCli(argv, env, (l) => lines.push(l), never)).toBe(2);
        expect(lines.join("\n")).toMatch(re);
      }
    });

    it("accepts ONE leading `--` (pnpm forwards it: `pnpm … migrate:dashboards -- --dry-run`), and no other", async () => {
      // The leading `--` is skipped, so parsing reaches the missing-URL check, not "unknown argument".
      const ok: string[] = [];
      expect(await runMigrationCli(["--", "--dry-run"], {}, (l) => ok.push(l), never)).toBe(2);
      expect(ok.join("\n")).toMatch(/no --database-url/);
      expect(ok.join("\n")).not.toMatch(/unknown argument/);
      for (const argv of [
        ["--dry-run", "--"],
        ["--", "--", "--dry-run"],
      ]) {
        const lines: string[] = [];
        expect(await runMigrationCli(argv, env, (l) => lines.push(l), never)).toBe(2);
        expect(lines.join("\n")).toMatch(/unknown argument: --(?!\S)/);
      }
    });

    // ── round 2: redactTarget never echoes a password ──────────────────────────────────
    it("redactTarget: scheme-confused URLs are not echoed; a normal URL prints host:port/db only", () => {
      expect(redactTarget("user:pass@host/db")).toBe("(not echoed)");
      expect(redactTarget("postgres:u:pw@h/d")).toBe("(not echoed)");
      expect(redactTarget("http://u:pw@h/d")).toBe("(not echoed)");
      expect(redactTarget("postgres:///db")).toBe("(not echoed)");
      expect(redactTarget("nonsense")).toBe("(not echoed)");
      const n = redactTarget("postgresql://u:pw@h:6543/db?password=qsecret&sslmode=require");
      expect(n).toBe("h:6543/db");
      expect(n).not.toMatch(/pw|qsecret/);
    });

    it("a leaky target is not echoed by the CLI either", async () => {
      const lines: string[] = [];
      await runMigrationCli(
        ["--dry-run", "--database-url", "user:pass@host/db"],
        {},
        (l) => lines.push(l),
        (async () => {
          throw new Error("stop");
        }) as unknown as typeof migrateDashboards
      );
      expect(lines.join("\n")).toContain("(not echoed)");
      expect(lines.join("\n")).not.toContain("pass");
    });

    it("exits non-zero when rows were rolled back, even with failed === 0", async () => {
      const rb = (async () => ({
        id: MIGRATION_ID,
        dryRun: false,
        scanned: 1,
        converted: 0,
        wouldConvert: 0,
        skipped: 0,
        failed: 0,
        notDualWritable: 0,
        rolledBack: 1,
        commitFailed: 0,
        parentUnconverted: 0,
        rows: [],
        startedAt: "",
        finishedAt: "",
      })) as unknown as typeof migrateDashboards;
      expect(await runMigrationCli(["--confirm-live"], env, () => {}, rb)).toBe(1);
    });

    it("the report file is written atomically (no temp file left behind)", async () => {
      await resetAppTables(pool);
      await legacyDashboard(await fixture("offline-plan"), "p");
      const dir = fs.mkdtempSync(`${process.env.TMPDIR ?? "/tmp"}/genui-report-`);
      const out = `${dir}/r.json`;
      const url = pool.options.connectionString as string;
      expect(
        await runMigrationCli(
          ["--confirm-live", "--database-url", url, "--report", out],
          {},
          () => {}
        )
      ).toBe(0);
      expect(JSON.parse(fs.readFileSync(out, "utf8")).converted).toBe(2);
      expect(fs.readdirSync(dir)).toEqual(["r.json"]);
      fs.rmSync(dir, { recursive: true });
    });
  });

  // ── round 2: a COMMIT failure is a failure ─────────────────────────────────────────────
  it("a COMMIT failure counts as failed, marks the rows rolled-back, exits 1, and is NOT recorded as applied; a re-run converts it", async () => {
    await resetAppTables(pool);
    const a = await legacyDashboard(await fixture("offline-plan"), "p");
    // A deferred constraint trigger fails only at COMMIT.
    await pool.query(
      `CREATE OR REPLACE FUNCTION app.test_fail_at_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected: fail at commit'; END $$`
    );
    await pool.query(
      "CREATE CONSTRAINT TRIGGER test_fail_at_commit AFTER INSERT ON app.experience_versions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.test_fail_at_commit()"
    );
    try {
      const url = pool.options.connectionString as string;
      const lines: string[] = [];
      expect(
        await runMigrationCli(["--confirm-live", "--database-url", url], {}, (l) => lines.push(l))
      ).toBe(1);
      const out = lines.join("\n");
      expect(out).toMatch(/failed 1/);
      expect(out).toMatch(/rolled back 2/);
      expect(out).toMatch(/may have been rolled back/);
      expect(out).toMatch(/re-run is idempotent/);
      expect(await versionHashOf(a.gen)).toBeUndefined();
      expect(await versionHashOf(a.vis)).toBeUndefined();
      expect(
        (await pool.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])).rows
      ).toHaveLength(0);
    } finally {
      await pool.query("DROP TRIGGER test_fail_at_commit ON app.experience_versions");
      await pool.query("DROP FUNCTION app.test_fail_at_commit()");
    }
    const r = await migrateDashboards(pool, { dryRun: false });
    expect(r.converted).toBe(2);
    expect(r.failed).toBe(0);
    expect(r.commitFailed).toBe(0);
    // A clean run IS recorded.
    expect(
      (await pool.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])).rows
    ).toHaveLength(1);
  });

  // ── round 2: progress accounts for every row ───────────────────────────────────────────
  it("progress reaches the total even after an abort (not-attempted rows are accounted for)", async () => {
    await resetAppTables(pool);
    const a = await legacyDashboard(await fixture("offline-plan"), "p");
    faults.throwOn = a.gen;
    const progress: [number, number][] = [];
    const r = await migrateDashboards(pool, {
      dryRun: false,
      onProgress: (d, t) => progress.push([d, t]),
    });
    expect(r.rows.map((x) => x.status)).toEqual(["failed", "not-attempted"]);
    expect(progress.at(-1)).toEqual([2, 2]);
  });

  // ── round 2: a lost lock connection aborts the run ─────────────────────────────────────
  it("the lock connection dying mid-run aborts cleanly with a partial report (CLI exit 1), never continuing unlocked", async () => {
    await resetAppTables(pool);
    const dashboards = [];
    for (let i = 0; i < 3; i++)
      dashboards.push(await legacyDashboard(await fixture("offline-plan"), `p${i}`));
    const killLockBackend = async () => {
      const key = BigInt(MIGRATION_LOCK_KEY);
      const { rows } = await pool.query<{ pid: number }>(
        "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND classid = $1::oid AND objid = $2::oid",
        [String(key >> 32n), String(key & 0xffffffffn)]
      );
      expect(rows).toHaveLength(1);
      await pool.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);
      for (;;) {
        const gone = await pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1", [
          rows[0]?.pid,
        ]);
        if (gone.rows.length === 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    // Kill the lock backend while the FIRST dashboard (keyset order) is mid-flight; the probe before
    // the second dashboard must notice.
    const ds = [...dashboards].sort((x, y) => (x.id < y.id ? -1 : 1));
    faults.before = { id: (ds[0] as { gen: string }).gen, run: killLockBackend };
    let last: MigrationReport | undefined;
    await expect(
      migrateDashboards(pool, { dryRun: false, onReport: (p) => void (last = p) })
    ).rejects.toBeInstanceOf(MigrationLockLostError);
    expect(last?.converted).toBe(2); // the first dashboard committed; the run then stopped
    // Stopped before finishing: something is still legacy, and nothing was recorded as applied.
    expect(
      (
        await pool.query(
          "SELECT count(*)::int AS n FROM app.checkpoints WHERE version_hash IS NULL"
        )
      ).rows[0].n
    ).toBeGreaterThan(0);
    expect(
      (await pool.query("SELECT 1 FROM app.schema_migrations WHERE id = $1", [MIGRATION_ID])).rows
    ).toHaveLength(0);
    // The pool is healthy and the lock is free: a re-run finishes.
    const rerun = await migrateDashboards(pool, { dryRun: false });
    expect(rerun.failed).toBe(0);
  });
});
