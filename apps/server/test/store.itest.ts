import { genesis } from "@loom-ui/core";
import { seal } from "@loom-ui/core/log";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgContentStore } from "../app/store/content";
import {
  addTokenUsage,
  createDashboard,
  deleteDashboard,
  getCheckpoint,
  getDashboard,
  getHead,
  listCheckpoints,
  listDashboards,
  renameDashboard,
  saveCheckpoint,
  setPublished,
} from "../app/store/dashboards";
import { experienceBlobs, getVersion, putVersion } from "../app/store/experiences";
import { createShare, getShare, revokeShare } from "../app/store/shares";
import {
  bumpMiss,
  listBaselines,
  removeBaseline,
  upsertBaseline,
} from "../app/store/toolBaselines";
import { migrateLoomDb } from "./db";

// Direct store integration against the real schema (loom+app tables). The store
// modules use the appDb singleton, so we only migrate to ensure the schema +
// seeded users exist. alice is a seeded owner (FK target).

/** A sealed one-version Experience for dashboard `id` (a checkpoint IS this since 6.3 D1b). */
const experienceFor = (id: string) =>
  seal(
    genesis({
      experienceId: id,
      intent: { objective: "p", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" },
    })
  );

let pool: Pool;
beforeAll(async () => {
  pool = await migrateLoomDb({ legacy: true });
  experienceBlobs.attach(new PgContentStore(pool));
});
afterAll(async () => {
  await pool?.end();
});

describe("dashboards store — lifecycle", () => {
  it("creates, reads, renames, publishes, lists, and deletes", async () => {
    const id = await createDashboard({ ownerId: "alice", title: "Ops board" });

    const created = await getDashboard(id);
    expect(created?.title).toBe("Ops board");
    expect(created?.ownerId).toBe("alice");

    await renameDashboard(id, "Renamed board");
    expect((await getDashboard(id))?.title).toBe("Renamed board");

    const list = await listDashboards("alice");
    expect(list.some((d) => d.id === id)).toBe(true);

    await deleteDashboard(id);
    expect(await getDashboard(id)).toBeUndefined();
  });

  it("accumulates LLM token usage into the dashboard's cumulative total", async () => {
    const id = await createDashboard({ ownerId: "alice", title: "Token board" });
    expect((await getDashboard(id))?.totalTokens).toEqual({ input: 0, output: 0 });

    const afterGen = await addTokenUsage(id, { input: 800, output: 400 });
    expect(afterGen).toEqual({ input: 800, output: 400 });

    const afterRefine = await addTokenUsage(id, { input: 120, output: 60 });
    expect(afterRefine).toEqual({ input: 920, output: 460 });
    expect((await getDashboard(id))?.totalTokens).toEqual({ input: 920, output: 460 });

    // A zero delta (the deterministic no-LLM refine) leaves the total unchanged.
    expect(await addTokenUsage(id, { input: 0, output: 0 })).toEqual({ input: 920, output: 460 });
  });
});

describe("checkpoints store", () => {
  it("saves a head-advancing checkpoint and reads it back", async () => {
    const dashId = await createDashboard({ ownerId: "alice", title: "Ckpt board" });
    const ckpt = await saveCheckpoint({
      dashboardId: dashId,
      kind: "generate",
      label: "initial",
      experience: experienceFor(dashId),
      fields: { title: "T" },
      expectedHeadId: null, // fresh dashboard, no head yet
    });

    expect((await getHead(dashId))?.id).toBe(ckpt.id); // head advanced to it
    expect((await listCheckpoints(dashId)).map((c) => c.id)).toContain(ckpt.id);
    const detail = await getCheckpoint(ckpt.id);
    expect(detail?.versionHash).toBeDefined();
    expect(detail?.fields).toEqual({ title: "T" });

    // published pointer round-trips
    await setPublished(dashId, ckpt.id);
    expect((await getDashboard(dashId))?.published).toBe(true);

    await deleteDashboard(dashId);
  });
});

describe("shares store", () => {
  it("creates, resolves, and revokes a share link", async () => {
    const dashId = await createDashboard({ ownerId: "alice", title: "Share board" });
    const ckpt = await saveCheckpoint({
      dashboardId: dashId,
      kind: "generate",
      label: "s",
      experience: experienceFor(dashId),
      fields: { title: "T" },
      expectedHeadId: null,
    });

    const token = await createShare({
      dashboardId: dashId,
      mode: "live",
      access: "review",
      checkpointId: ckpt.id,
      createdBy: "alice",
    });
    const share = await getShare(token);
    expect(share?.dashboardId).toBe(dashId);
    expect(share?.access).toBe("review");

    expect(await revokeShare(dashId, token)).toBe(true);
    expect(await getShare(token)).toBeUndefined();

    await deleteDashboard(dashId);
  });
});

describe("toolBaselines store (tool-watch persistence)", () => {
  it("upserts, lists, bumps misses, resets on re-upsert, and removes", async () => {
    const name = `test.tool.${Date.now()}`;
    await upsertBaseline({
      toolName: name,
      schemaHash: "h1",
      description: "d",
      sightings: 1,
      announced: false,
    });
    expect((await listBaselines()).some((b) => b.toolName === name)).toBe(true);

    expect(await bumpMiss(name)).toBe(1);
    expect(await bumpMiss(name)).toBe(2);

    // Re-upsert resets miss_count (the SQL sets miss_count = 0 on conflict).
    await upsertBaseline({
      toolName: name,
      schemaHash: "h1",
      description: "d",
      sightings: 2,
      announced: true,
    });
    expect((await listBaselines()).find((b) => b.toolName === name)?.missCount).toBe(0);

    await removeBaseline(name);
    expect((await listBaselines()).some((b) => b.toolName === name)).toBe(false);
  });
});

describe("checkpoints carry a sealed Experience", () => {
  it("round-trips a version through the content store with loom-ui's tamper check", async () => {
    const id = await createDashboard({ ownerId: "alice", title: "Exp board" });
    const exp = seal(
      genesis({
        experienceId: id,
        intent: { objective: "p", source: "user" },
        meta: {
          author: "alice",
          createdAt: "2026-09-23T00:00:00Z",
          sourceKind: "genui.dashboard",
        },
      })
    );
    expect(exp.versionHash).not.toBe("");
    const ckpt = await saveCheckpoint({
      dashboardId: id,
      kind: "generate",
      label: "p",
      experience: exp,
      fields: { title: "Exp board" },
      expectedHeadId: null,
    });
    const head = await getHead(id);
    expect(head?.versionHash).toBe(exp.versionHash);
    expect(head?.fields).toEqual({ title: "Exp board" });
    expect((await getCheckpoint(ckpt.id))?.versionHash).toBe(exp.versionHash);
    const listed = await listCheckpoints(id);
    expect(listed[0]?.versionHash).toBe(exp.versionHash);
    expect(listed[0]?.fields).toEqual({ title: "Exp board" });
    expect(await getVersion(exp.versionHash)).toEqual(exp);

    // Idempotent: putting the same version again is a no-op that yields the same hash.
    expect((await putVersion(id, exp)).versionHash).toBe(exp.versionHash);
    // An unsealed experience is sealed on the way in.
    expect((await putVersion(id, { ...exp, versionHash: "" })).versionHash).toBe(exp.versionHash);

    // A row from before the Experience model (legacy columns only, no version) is ARCHIVED to the
    // code: it has no version and no fields, and NOTHING of its legacy columns is read back.
    const legacyId = "ckpt_legacy_store_itest";
    await pool.query(
      `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest)
       VALUES ($1, $2, 99, 'prompt', 'legacy', $3, $4)`,
      [
        legacyId,
        id,
        JSON.stringify({ blueprintId: "bp", title: "Legacy title", components: [] }),
        JSON.stringify({ nodes: [] }),
      ]
    );
    const legacyRow = await getCheckpoint(legacyId);
    expect(legacyRow?.versionHash).toBeUndefined();
    expect(legacyRow?.fields).toBeUndefined();
    expect(legacyRow).not.toHaveProperty("layout");
    expect(legacyRow).not.toHaveProperty("manifest");
    await pool.query("DELETE FROM app.checkpoints WHERE id = $1", [legacyId]);

    await expect(getVersion("sha256:nope")).rejects.toMatchObject({ status: 404 });

    // Tamper: flip a byte in the blob → the read is refused, never served.
    const { rows } = await pool.query(
      "SELECT content_ref FROM app.experience_versions WHERE version_hash = $1",
      [exp.versionHash]
    );
    await pool.query(
      `UPDATE app.content_blobs SET bytes = convert_to(replace(convert_from(bytes,'UTF8'), '"objective":"p"', '"objective":"q"'),'UTF8') WHERE address = $1`,
      [rows[0].content_ref]
    );
    experienceBlobs.clearMemory(); // drop the memory tier's copy: the read must reach Postgres
    const err = await getVersion(exp.versionHash).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 500 });
    expect((err as Error).message).toMatch(/tampered|not an Experience/);
  });
});
