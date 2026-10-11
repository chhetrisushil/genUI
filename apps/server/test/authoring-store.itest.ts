import type { PublicLayoutSchema } from "@genui/shared";
import { type Experience, type Operation, genesis } from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrivateExecutionManifest } from "../app/compose/manifest";
import { reduceAuthoringOp } from "../app/flows/apply-authoring-operation/flow";
import { createAuthoringService } from "../app/services/authoringBlueprints";
import { quickJsSpec, widget } from "../app/services/authoringFixtures.test-support";
import { PgAuthoringStore } from "../app/services/authoringStore";
import {
  AUTHORING_MIGRATION_ID,
  assertAuthoringReady,
  authoringAncestry,
  authoringReady,
  getAuthoringVersion,
  listAuthoringVersions,
  putAuthoringVersion,
  recordLegacySidecar,
} from "../app/store/authoringVersions";
import { PgContentStore } from "../app/store/content";
import { createDashboard, deleteDashboard, saveCheckpoint } from "../app/store/dashboards";
import { experienceBlobs, putVersion, sweepOrphanVersions } from "../app/store/experiences";
import { migrateLoomDb } from "./db";

// Slice 6.2 / A2 against the real schema: the authoring store beside the dashboard one. The
// regressions that matter are RETENTION ones — an authoring version must survive the dashboard
// orphan sweep, and a QuickJS script shared with a dashboard must survive that dashboard's
// deletion (collectUnreferenced and the content store's delete both consult the authoring refs).

let pool: Pool;
const svc = () =>
  createAuthoringService({
    store: new PgAuthoringStore(),
    reduce: async (input) => reduceAuthoringOp(input),
  });

beforeAll(async () => {
  pool = await migrateLoomDb();
  experienceBlobs.attach(new PgContentStore(pool));
}, 60_000);
afterAll(async () => {
  await pool?.end();
});

const layout: PublicLayoutSchema = { blueprintId: "bp", title: "T", components: [] };
const manifest: PrivateExecutionManifest = { nodes: [] };
const RUN = Date.now().toString(36);

const count = async (sql: string, params: unknown[] = []): Promise<number> =>
  Number((await pool.query<{ n: string }>(sql, params)).rows[0]?.n);
const blobExists = async (address: string): Promise<boolean> =>
  (await pool.query("SELECT 1 FROM app.content_blobs WHERE address = $1", [address])).rowCount ===
  1;
const putScript = async (name: string): Promise<string> =>
  (await experienceBlobs.put(new TextEncoder().encode(`// ${name} ${RUN}\nreturn input;`)))
    .__loomContent;

/** An Experience owned by `owner` whose provider `handle` runs the QuickJS script at `address`. */
function withScript(owner: string, handle: string, address: string): Experience {
  const base = seal(
    genesis({
      experienceId: owner,
      intent: { objective: `retention ${RUN}`, source: "user" },
      meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "test" },
    })
  );
  const r = reduceAuthoringOp({
    base,
    op: { type: "remapProvider", handle, spec: quickJsSpec(handle, address) },
  });
  if (!r.ok) throw new Error(r.finding.message);
  return seal(r.experience);
}

describe("the service on Postgres", () => {
  const ins = (parentId: string, id: string, order: string): Operation => ({
    type: "insertNode",
    parentId,
    node: widget(id, order),
  });

  it("create / op / stale base / refine landing, with versions listed from the denormalised rows", async () => {
    const s = svc();
    const bp = await s.createBlueprint({ ownerId: "alice", title: `Board ${RUN}` });
    const id = bp.lineage.id;
    const r1 = await s.applyOp({ blueprintId: id, op: ins("root", "w1", "V"), author: "alice" });
    expect(r1.ok).toBe(true);
    expect(r1.head?.experienceId).toBe(id);
    await expect(
      s.applyOp({
        blueprintId: id,
        op: ins("root", "w2", "W"),
        author: "alice",
        expectedHead: bp.head.versionHash,
      })
    ).rejects.toMatchObject({ status: 409 });
    const refined = await s.landRefinement({
      blueprintId: id,
      instruction: "add two",
      materialized: [ins("root", "a", "X"), ins("root", "b", "Y")],
      author: "alice",
    });
    expect(refined.ok).toBe(true);

    const graph = await s.graphOf(id);
    expect(graph.versions.map((v) => v.versionHash)).toEqual([
      bp.head.versionHash,
      r1.versionHash,
      refined.versionHash,
    ]);
    expect(graph.operations.map((o) => o.seq)).toEqual([0, 1]);
    expect(graph.operations[1]?.op.type).toBe("prompt");
    expect((await s.scrubBlueprint({ blueprintId: id })).matchesStored).toBe(true);
    // Stored bytes read back through loom-ui's tamper check.
    experienceBlobs.clearMemory();
    expect(await getAuthoringVersion(r1.versionHash as string)).toEqual(r1.head);
    expect(await getAuthoringVersion("sha256:nope")).toBeUndefined();
  });

  it("a writer that loses the head compare-and-set leaves NO version, blob or op behind", async () => {
    const store = new PgAuthoringStore();
    let rival: (() => Promise<unknown>) | undefined;
    const s = createAuthoringService({
      store,
      reduce: async (input) => {
        const f = rival;
        rival = undefined;
        await f?.();
        return reduceAuthoringOp(input);
      },
    });
    const bp = await s.createBlueprint({ ownerId: "alice", title: `Race ${RUN}` });
    const id = bp.lineage.id;
    rival = () => s.applyOp({ blueprintId: id, op: ins("root", "rival", "V"), author: "bob" });
    const versionsBefore = await count(
      "SELECT count(*) AS n FROM app.authoring_versions WHERE lineage_id = $1",
      [id]
    );
    await expect(
      s.applyOp({ blueprintId: id, op: ins("root", "loser-node", `W${RUN}`), author: "alice" })
    ).rejects.toMatchObject({ status: 409 });
    // genesis + the rival's version only.
    expect(
      await count("SELECT count(*) AS n FROM app.authoring_versions WHERE lineage_id = $1", [id])
    ).toBe(versionsBefore + 1);
    expect((await s.graphOf(id)).operations.map((o) => o.author)).toEqual(["bob"]);
    expect(
      await count(
        `SELECT count(*) AS n FROM app.content_blobs WHERE position(convert_to('loser-node', 'UTF8') in bytes) > 0`
      )
    ).toBe(0); // the loser's bytes were deleted again
  });

  it("concurrent writers serialise: seqs are unique and contiguous, every winner is in the chain", async () => {
    const s = svc();
    const bp = await s.createBlueprint({ ownerId: "alice", title: `Parallel ${RUN}` });
    const id = bp.lineage.id;
    const results = await Promise.allSettled(
      ["a", "b", "c", "d", "e"].map((n, i) =>
        s.applyOp({ blueprintId: id, op: ins("root", n, String.fromCharCode(66 + i)), author: n })
      )
    );
    const won = results.filter((r) => r.status === "fulfilled" && r.value.ok).length;
    for (const r of results)
      if (r.status === "rejected") expect(r.reason).toMatchObject({ status: 409 });
    expect(won).toBeGreaterThanOrEqual(1);
    const ops = (await s.graphOf(id)).operations;
    expect(ops.map((o) => o.seq)).toEqual([...Array(won).keys()]);
    expect(ops.at(-1)?.resultVersion).toBe((await s.loadHead(id)).lineage.headVersion);
    for (let i = 1; i < ops.length; i++)
      expect(ops[i]?.baseVersion).toBe(ops[i - 1]?.resultVersion); // a linear chain
    expect((await s.scrubBlueprint({ blueprintId: id })).matchesStored).toBe(true);
  });

  it("fork then edit: the child's version belongs to the CHILD and its scrub matches (U5)", async () => {
    const s = svc();
    const parent = await s.createBlueprint({ ownerId: "alice", title: `Parent ${RUN}` });
    await s.applyOp({
      blueprintId: parent.lineage.id,
      op: ins("root", "p1", "V"),
      author: "alice",
    });
    const fork = await s.forkBlueprint({ blueprintId: parent.lineage.id, ownerId: "alice" });
    const edit = await s.applyOp({
      blueprintId: fork.lineage.id,
      op: ins("root", "c1", "W"),
      author: "alice",
    });
    expect(edit.head?.experienceId).toBe(fork.lineage.id);
    const rows = await listAuthoringVersions(fork.lineage.id);
    expect(rows.map((r) => r.versionHash)).toEqual([edit.versionHash]); // filed under the child
    expect(
      (await listAuthoringVersions(parent.lineage.id)).some(
        (r) => r.versionHash === edit.versionHash
      )
    ).toBe(false);
    expect((await s.scrubBlueprint({ blueprintId: fork.lineage.id })).matchesStored).toBe(true);
    expect((await s.graphOf(fork.lineage.id)).versions[0]?.versionHash).toBe(fork.head.versionHash);
    // The recursive ancestry query sees across the lineage boundary.
    const anc = await authoringAncestry(edit.versionHash as string);
    expect(anc.has(fork.head.versionHash)).toBe(true);
    expect(anc.size).toBe(3); // edit, the parent's head (the barrier), the parent's genesis
  });

  it("rebase (clean + conflict) and merge (clean + conflict + key conflict)", async () => {
    const s = svc();
    const trunk = await s.createBlueprint({ ownerId: "alice", title: `Trunk ${RUN}` });
    const a = await s.forkBlueprint({ blueprintId: trunk.lineage.id, ownerId: "alice" });
    const b = await s.forkBlueprint({ blueprintId: trunk.lineage.id, ownerId: "bob" });
    const oa = await s.applyOp({
      blueprintId: a.lineage.id,
      op: {
        type: "insertNode",
        parentId: "root",
        node: widget("na", "V", { label: { key: "t", fallback: "One" } }),
      },
      author: "alice",
    });
    const ob = await s.applyOp({
      blueprintId: b.lineage.id,
      op: {
        type: "insertNode",
        parentId: "root",
        node: widget("nb", "W", { label: { key: "t", fallback: "Two" } }),
      },
      author: "bob",
    });
    // key conflict: nothing lands
    const lineagesBefore = await count("SELECT count(*) AS n FROM app.blueprint_lineages");
    const kc = await s.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: ob.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(kc.ok).toBe(false);
    expect(kc.conflicts.some((c) => c.kind === "message/message")).toBe(true);
    expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(lineagesBefore);

    // clean merge: a third fork adds a different, unlabelled node
    const c = await s.forkBlueprint({ blueprintId: trunk.lineage.id, ownerId: "carol" });
    const oc = await s.applyOp({
      blueprintId: c.lineage.id,
      op: ins("root", "nc", "X"),
      author: "carol",
    });
    const clean = await s.mergeBlueprints({
      ourVersion: oa.versionHash as string,
      theirVersion: oc.versionHash as string,
      ownerId: "alice",
      author: "alice",
    });
    expect(clean.ok).toBe(true);
    const merged = (await s.loadHead(clean.blueprintId as string)).head;
    expect(merged.parents).toEqual([oa.versionHash, oc.versionHash]);
    expect(merged.experienceId).toBe(clean.blueprintId);

    // rebase: replay carol's log onto alice's head — clean.
    const rb = await s.rebaseBlueprint({
      blueprintId: c.lineage.id,
      ontoVersion: (await s.loadHead(a.lineage.id)).lineage.headVersion,
      ownerId: "carol",
      author: "carol",
    });
    expect(rb.ok).toBe(true);
    expect((await s.scrubBlueprint({ blueprintId: rb.blueprintId as string })).matchesStored).toBe(
      true
    );
    // A real conflict: replay op 0 (insert nc) onto a base that already holds nc; nothing lands.
    const lineagesAtConflict = await count("SELECT count(*) AS n FROM app.blueprint_lineages");
    const dup = await s.rebaseBlueprint({
      blueprintId: c.lineage.id,
      ontoVersion: oc.versionHash as string,
      ownerId: "carol",
      author: "carol",
    });
    expect(dup).toMatchObject({ ok: false, conflictOpSeq: 0 });
    expect(await count("SELECT count(*) AS n FROM app.blueprint_lineages")).toBe(
      lineagesAtConflict
    );
  });
});

describe("retention (regressions): authoring versions and the blobs they share", () => {
  it("deleting a dashboard that shares a QuickJS script with a blueprint keeps the script and the blueprint readable", async () => {
    const shared = await putScript("shared");
    const dashOnly = await putScript("dashboard-only");

    const dashboardId = await createDashboard({ ownerId: "alice", title: `Shares ${RUN}` });
    let dashExp = withScript(dashboardId, "h_shared", shared);
    const more = reduceAuthoringOp({
      base: dashExp,
      op: { type: "remapProvider", handle: "h_only", spec: quickJsSpec("h_only", dashOnly) },
    });
    if (!more.ok) throw new Error(more.finding.message);
    dashExp = seal(more.experience);
    await saveCheckpoint({
      dashboardId,
      kind: "generate",
      label: "x",
      layout,
      manifest,
      experience: dashExp,
      fields: { title: "t" },
      expectedHeadId: null,
    });

    const s = svc();
    const bp = await s.createBlueprint({ ownerId: "alice", title: `Shared script ${RUN}` });
    const applied = await s.applyOp({
      blueprintId: bp.lineage.id,
      op: { type: "remapProvider", handle: "h_shared", spec: quickJsSpec("h_shared", shared) },
      author: "alice",
    });
    expect(applied.ok).toBe(true);
    expect(
      await count("SELECT count(*) AS n FROM app.authoring_version_refs WHERE blob_address = $1", [
        shared,
      ])
    ).toBe(1);

    // The foreign keys make a delete of a referenced blob ERROR rather than lose data, so the
    // reference predicate is what decides liveness: the dashboard delete must SUCCEED (a predicate
    // that dropped the authoring refs would make it throw) while the shared blob survives.
    await expect(deleteDashboard(dashboardId)).resolves.toBeUndefined();

    // Not vacuous: the dashboard's OWN script went with it…
    expect(await blobExists(dashOnly)).toBe(false);
    // …but the one the blueprint names survived, and the blueprint still reads and scrubs.
    expect(await blobExists(shared)).toBe(true);
    experienceBlobs.clearMemory();
    const back = await getAuthoringVersion(applied.versionHash as string);
    expect(back?.providers.h_shared?.reshaping.scriptRef).toBe(shared);
    expect((await s.scrubBlueprint({ blueprintId: bp.lineage.id })).matchesStored).toBe(true);
  });

  it("the content store's reference-aware delete keeps a blob an authoring version names", async () => {
    const script = await putScript("delete-guard");
    const loose = await putScript("delete-control");
    const s = svc();
    const bp = await s.createBlueprint({ ownerId: "alice", title: `Delete guard ${RUN}` });
    await s.applyOp({
      blueprintId: bp.lineage.id,
      op: { type: "remapProvider", handle: "h", spec: quickJsSpec("h", script) },
      author: "alice",
    });
    // Both deletes SUCCEED: the predicate (not an FK error) is what keeps the referenced one.
    await expect(experienceBlobs.delete({ __loomContent: script })).resolves.toBeUndefined();
    await expect(experienceBlobs.delete({ __loomContent: loose })).resolves.toBeUndefined();
    expect(await blobExists(script)).toBe(true);
    expect(await blobExists(loose)).toBe(false); // the control: an unreferenced blob IS deleted
  });

  it("the orphan sweep never reaps authoring versions, nor a script they share with a reaped dashboard version", async () => {
    const shared = await putScript("sweep-shared");
    const s = svc();
    const bp = await s.createBlueprint({ ownerId: "alice", title: `Sweep ${RUN}` });
    const applied = await s.applyOp({
      blueprintId: bp.lineage.id,
      op: { type: "remapProvider", handle: "h", spec: quickJsSpec("h", shared) },
      author: "alice",
    });
    // A genuine orphan: a dashboard version whose dashboard does not exist, naming the same script.
    const orphan = withScript(`ghost_${RUN}`, "h", shared);
    await putVersion(`ghost_${RUN}`, orphan);
    // Everything is "old" now: only the reference rules may save the authoring side.
    await pool.query("UPDATE app.authoring_versions SET created_at = now() - interval '3 hours'");

    // The sweep must SUCCEED (a dropped authoring predicate would hit the FK and throw).
    let reaped: string[] = [];
    await expect(
      sweepOrphanVersions(0).then((r) => {
        reaped = r;
      })
    ).resolves.toBeUndefined();
    expect(
      await count("SELECT count(*) AS n FROM app.experience_versions WHERE version_hash = $1", [
        orphan.versionHash,
      ])
    ).toBe(0); // the sweep ran
    expect(reaped).not.toContain(shared); // the shared script is not collected…
    expect(await blobExists(shared)).toBe(true);
    // …and the authoring versions are untouched.
    for (const h of [bp.head.versionHash, applied.versionHash as string])
      expect(
        await count("SELECT count(*) AS n FROM app.authoring_versions WHERE version_hash = $1", [h])
      ).toBe(1);
    experienceBlobs.clearMemory();
    expect((await getAuthoringVersion(applied.versionHash as string))?.versionHash).toBe(
      applied.versionHash
    );
  });
});

describe("insertAuthoringVersion on an existing hash", () => {
  it("does not pin a second blob under it: the new bytes are deleted, no refs row is added", async () => {
    const e = seal(
      genesis({
        experienceId: `bp_dup_${RUN}`,
        intent: { objective: `dup ${RUN}`, source: "user" },
        meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "test" },
      })
    );
    // The hash already exists, filed under a DIFFERENT blob than the one this write puts.
    const other = await putScript("dup-other");
    await pool.query(
      `INSERT INTO app.authoring_versions (version_hash, lineage_id, parents, author, source_kind, content_ref)
       VALUES ($1, $2, '[]', 'alice', 'test', $3)`,
      [e.versionHash, e.experienceId, other]
    );
    try {
      const { ref } = await putAuthoringVersion(e);
      expect(ref.__loomContent).not.toBe(other);
      expect(await blobExists(ref.__loomContent)).toBe(false); // the newly written blob is gone
      expect(
        await count(
          "SELECT count(*) AS n FROM app.authoring_version_refs WHERE blob_address = $1",
          [ref.__loomContent]
        )
      ).toBe(0);
      expect(await blobExists(other)).toBe(true); // the existing version's blob stays
      expect(
        await count("SELECT count(*) AS n FROM app.authoring_versions WHERE version_hash = $1", [
          e.versionHash,
        ])
      ).toBe(1);
    } finally {
      await pool.query("DELETE FROM app.authoring_versions WHERE version_hash = $1", [
        e.versionHash,
      ]);
    }
  });
});

describe("the legacy sidecar A3 needs", () => {
  const exp = (n: number): Experience =>
    seal(
      genesis({
        experienceId: `bp_sidecar_${RUN}`,
        intent: { objective: `sidecar ${RUN} ${n}`, source: "user" },
        meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "test" },
      })
    );
  const floor = { minSdkVersion: "1.2.0", components: [{ name: "metric_card", version: "1.0.0" }] };

  it("persists old hash, old parents, old blueprint id and the old floor beside the new version", async () => {
    const e = exp(1);
    const old = `v_${RUN}1`;
    await putAuthoringVersion(e, {
      createdAt: "2026-01-02T03:04:05.000Z",
      legacy: {
        oldHash: old,
        legacyBlueprintId: "bp_old",
        legacyParents: ["v_p1", "v_p2"],
        legacyFloor: floor,
        findings: [{ code: "x", severity: "warn", message: "m" }],
      },
    });
    const { rows } = await pool.query("SELECT * FROM app.authoring_hash_map WHERE old_hash = $1", [
      old,
    ]);
    expect(rows[0]).toMatchObject({
      new_hash: e.versionHash,
      lineage_id: e.experienceId,
      legacy_blueprint_id: "bp_old",
      legacy_parents: ["v_p1", "v_p2"],
      legacy_floor: floor,
      findings: [{ code: "x", severity: "warn", message: "m" }],
    });
    expect(
      (await listAuthoringVersions(e.experienceId)).find((v) => v.versionHash === e.versionHash)
        ?.createdAt
    ).toBe("2026-01-02T03:04:05.000Z");
    // Idempotent for the same pair.
    await putAuthoringVersion(e, {
      legacy: { oldHash: old, legacyParents: [], legacyFloor: floor },
    });
    expect(
      await count("SELECT count(*) AS n FROM app.authoring_hash_map WHERE old_hash = $1", [old])
    ).toBe(1);
  });

  it("old -> new is MANY-TO-ONE: a second old hash on the same new hash is recorded and reported, not a crash", async () => {
    const e = exp(2);
    await putAuthoringVersion(e, {
      legacy: { oldHash: `v_${RUN}2a`, legacyParents: [], legacyFloor: floor },
    });
    const client = await pool.connect();
    try {
      const r = await recordLegacySidecar(client, e, {
        oldHash: `v_${RUN}2b`,
        legacyParents: [],
        legacyFloor: { ...floor, minSdkVersion: "9.9.9" },
      });
      expect(r.collidesWith).toEqual([`v_${RUN}2a`]);
    } finally {
      client.release();
    }
    const { rows } = await pool.query(
      "SELECT legacy_floor FROM app.authoring_hash_map WHERE new_hash = $1 ORDER BY old_hash",
      [e.versionHash]
    );
    expect(rows.map((r) => r.legacy_floor.minSdkVersion)).toEqual(["1.2.0", "9.9.9"]); // both floors survive
  });

  it("refuses to re-map an old hash to a different new hash, and rolls the version back with it", async () => {
    const e1 = exp(3);
    const e2 = exp(4);
    const old = `v_${RUN}3`;
    await putAuthoringVersion(e1, {
      legacy: { oldHash: old, legacyParents: [], legacyFloor: floor },
    });
    await expect(
      putAuthoringVersion(e2, { legacy: { oldHash: old, legacyParents: [], legacyFloor: floor } })
    ).rejects.toThrow(/already mapped/);
    expect(
      await count("SELECT count(*) AS n FROM app.authoring_versions WHERE version_hash = $1", [
        e2.versionHash,
      ])
    ).toBe(0);
  });
});

describe("the boot guard (U6: migrate-before-serve)", () => {
  it("is ready when the migration ran or nothing legacy exists; 503 otherwise", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM app.schema_migrations WHERE id = $1", [
        AUTHORING_MIGRATION_ID,
      ]);
      await client.query("DELETE FROM app.blueprint_versions");
      expect(await authoringReady(client)).toBe(true); // nothing to migrate
      await client.query(
        `INSERT INTO app.blueprint_versions (version_hash, blueprint_id, parents, layout, providers, vocabulary_floor, meta)
         VALUES ('v_legacy', 'bp_legacy', '[]', '{}', '{}', '{}', '{}')`
      );
      expect(await authoringReady(client)).toBe(false);
      await expect(assertAuthoringReady(client)).rejects.toMatchObject({
        status: 503,
        message: "authoring data not migrated — run migrate:authoring",
      });
      await client.query("INSERT INTO app.schema_migrations (id, report) VALUES ($1, '{}')", [
        AUTHORING_MIGRATION_ID,
      ]);
      expect(await authoringReady(client)).toBe(true);
      await expect(assertAuthoringReady(client)).resolves.toBeUndefined();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
