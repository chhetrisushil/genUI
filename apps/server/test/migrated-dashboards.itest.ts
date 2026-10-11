import type { CheckpointDetail, DashboardDetail, ForkResponse } from "@genui/shared";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { legacyFixtures } from "../app/experience/fixtures.test-support";
import { PgContentStore } from "../app/store/content";
import { createDashboard, deleteDashboard, getCheckpoint } from "../app/store/dashboards";
import { experienceBlobs } from "../app/store/experiences";
import { migrateDashboards } from "../app/store/migrations/2026-09-23-dashboards-experience";
import { scripts } from "../app/wiring";
import { migrateLoomDb } from "./db";
import { expectNoLegacyLayout } from "./noLayout";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Every other route-level itest drives dashboards the 6.3 server WROTE. A dashboard that exists
// today was written by a 6.1/6.2 server, converted by `migrate:dashboards`, and is then served by a
// server that has never seen a legacy column. This is that path, end to end through HTTP: a legacy
// two-checkpoint chain -> the migration -> detail, history, a preview of the OLDEST checkpoint,
// restore, fork, a live share and the published public page.

let close: () => Promise<void>;
let serverUrl: string;
let alice: ApiClient;
let pool: Pool;
const made: string[] = [];

beforeAll(async () => {
  // The server first: its boot guard needs a database with no unconverted row.
  const server = await startTestServer();
  serverUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(serverUrl, await login(serverUrl, "alice"));
  pool = await migrateLoomDb({ legacy: true });
  const durable = new PgContentStore(pool);
  experienceBlobs.attach(durable);
  scripts.attach(durable);
}, 90_000);
afterAll(async () => {
  await close?.();
  if (pool !== undefined) {
    for (const id of made) await deleteDashboard(id);
    await pool.end();
  }
});

async function legacyChain(): Promise<{ id: string; first: string; head: string }> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("fixture gone");
  const title =
    typeof fx.layout.title === "string" ? fx.layout.title : fx.layout.title.defaultMessage;
  const id = await createDashboard({ ownerId: fx.ownerId, title });
  made.push(id);
  const moved = {
    ...fx.layout,
    components: fx.layout.components.map((c, i) =>
      i === 0 ? { ...c, position: { ...c.position, y: c.position.y + 10 } } : c
    ),
  };
  const ids: string[] = [];
  for (const [seq, layout, kind, label] of [
    [0, fx.layout, "generate", "the prompt"],
    [1, moved, "visual", "moved"],
  ] as const) {
    const cp = `cp_${id}_${seq}`;
    await pool.query(
      `INSERT INTO app.checkpoints (id, dashboard_id, seq, kind, label, public_layout, private_manifest, parent_checkpoint_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        cp,
        id,
        seq,
        kind,
        label,
        JSON.stringify({ ...layout, blueprintId: id }),
        JSON.stringify(fx.manifest),
        ids[seq - 1] ?? null,
      ]
    );
    ids.push(cp);
  }
  await pool.query(
    "UPDATE app.dashboards SET current_checkpoint_id = $2, status = 'saved' WHERE id = $1",
    [id, ids[1]]
  );
  return { id, first: ids[0] as string, head: ids[1] as string };
}

describe("a dashboard MIGRATED by migrate:dashboards is served by every route", () => {
  let id: string;
  let first: string;
  let head: string;

  beforeAll(async () => {
    // A migrated dashboard is one whose rows were legacy until the migration ran.
    ({ id, first, head } = await legacyChain());
    expect((await getCheckpoint(head))?.versionHash).toBeUndefined(); // legacy going in
    const report = await migrateDashboards(pool, { dryRun: false });
    expect(report.failed).toBe(0);
    expect(report.converted).toBe(2);
    expect((await getCheckpoint(head))?.versionHash).toMatch(/^sha256:/);
    expect((await getCheckpoint(first))?.fields).toBeDefined(); // the migration wrote the fields too
  }, 120_000);

  it("detail: 200 with the compiled wire and no legacy layout", async () => {
    const d = await alice.json<DashboardDetail>("GET", `/api/dashboards/${id}`);
    expect(d.blueprint).toBeDefined();
    expect(d.inventory?.handles.length).toBeGreaterThan(0);
    expect(d.dashboard).toBeDefined();
    expectNoLegacyLayout(d, "migrated detail");
  });

  it("history lists both checkpoints; a preview of the OLDEST one serves its own wire", async () => {
    const list = await alice.json<{ checkpoints: CheckpointDetail[] }>(
      "GET",
      `/api/dashboards/${id}/checkpoints`
    );
    expect(list.checkpoints.map((c) => c.id).sort()).toEqual([first, head].sort());
    const preview = await alice.json<DashboardDetail>(
      "GET",
      `/api/dashboards/${id}?checkpointId=${first}`
    );
    expect(preview.blueprint).toBeDefined();
    expectNoLegacyLayout(preview, "migrated checkpoint preview");
  });

  it("restore re-seals a migrated checkpoint as a new head", async () => {
    const res = await alice("POST", `/api/dashboards/${id}/checkpoints/${first}/restore`);
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await alice.json<{ checkpoints: CheckpointDetail[] }>(
      "GET",
      `/api/dashboards/${id}/checkpoints`
    );
    expect(after.checkpoints.length).toBe(3);
  });

  it("fork copies a migrated checkpoint into a new, servable dashboard", async () => {
    const res = await alice("POST", `/api/dashboards/${id}/checkpoints/${first}/fork`);
    expect(res.status, await res.clone().text()).toBe(200);
    const forked = ((await res.json()) as ForkResponse).dashboardId;
    made.push(forked);
    const d = await alice.json<DashboardDetail>("GET", `/api/dashboards/${forked}`);
    expect(d.blueprint).toBeDefined();
  });

  it("a live share of a migrated dashboard serves the wire to its recipient", async () => {
    const { token } = await alice.json<{ token: string }>("POST", `/api/dashboards/${id}/share`, {
      mode: "live",
      access: "review",
    });
    const bob = await login(serverUrl, "bob");
    const res = await fetch(`${serverUrl}/api/shared/${token}`, {
      headers: { authorization: `Bearer ${bob}` },
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as { blueprint?: unknown };
    expect(body.blueprint).toBeDefined();
    expectNoLegacyLayout(body, "migrated shared view");
  });

  it("publishing a migrated dashboard yields a public page that serves its wire", async () => {
    const pub = await alice.json<{ publicToken?: string }>(
      "POST",
      `/api/dashboards/${id}/publish`,
      {}
    );
    expect(pub.publicToken).toBeDefined();
    const res = await fetch(`${serverUrl}/api/public/pages/${pub.publicToken}`);
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const body = JSON.parse(text) as { blueprint?: unknown };
    expect(body.blueprint).toBeDefined();
    expectNoLegacyLayout(body, "migrated public page");
  });
});
