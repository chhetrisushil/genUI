import type {
  CheckpointDetail,
  DashboardDetail,
  GenerateResponse,
  HydrationResponse,
  PublicLayoutSchema,
} from "@genui/shared";
import type { Experience } from "@loom-ui/core";
import { decodeValue, putExperience } from "@loom-ui/core/log";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrivateExecutionManifest } from "../app/compose/manifest";
import { PgContentStore } from "../app/store/content";
import {
  createDashboard,
  getCheckpoint,
  getDashboard,
  getHead,
  saveCheckpoint,
} from "../app/store/dashboards";
import {
  backfillExperienceRefs,
  experienceBlobs,
  getVersion,
  putVersion,
  sweepOrphanVersions,
} from "../app/store/experiences";
import { migrateLoomDb } from "./db";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Slice 6.1, Part D5, end to end against Postgres (offline effects): every writer dual-writes a
// sealed Experience, a legacy head converts on its first write (never 409), `hydrate` serves an
// Experience checkpoint through serveHandles, and only the head repairs.

let close: () => Promise<void>;
let serverUrl: string;
let alice: ApiClient;
let pool: Pool;

beforeAll(async () => {
  const server = await startTestServer();
  serverUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));
  pool = await migrateLoomDb();
  experienceBlobs.attach(new PgContentStore(pool));
}, 90_000);

afterAll(async () => {
  await close?.();
  await pool?.end();
});

const versionHashOf = async (checkpointId: string): Promise<string | null> =>
  (
    await pool.query<{ version_hash: string | null }>(
      "SELECT version_hash FROM app.checkpoints WHERE id = $1",
      [checkpointId]
    )
  ).rows[0]?.version_hash ?? null;

async function headOf(dashboardId: string) {
  const head = await getHead(dashboardId);
  if (head === undefined) throw new Error(`no head for ${dashboardId}`);
  return head;
}

const requestsOf = (layout: PublicLayoutSchema) =>
  layout.components
    .filter((c) => c.opaqueHandle !== undefined)
    .map((c) => ({
      componentId: c.id,
      opaqueHandle: c.opaqueHandle as string,
      priority: c.priority,
    }));

const hydrate = (dashboardId: string, layout: PublicLayoutSchema, extra: object = {}) =>
  alice.json<HydrationResponse>("POST", "/api/hydrate", {
    batchId: `x-${Math.random().toString(36).slice(2)}`,
    dashboardId,
    requests: requestsOf(layout),
    ...extra,
  });

/** Distinctive, so its absence from a served Blueprint means something. */
const PROMPT = "sales overview for the quarterly zebra review";

describe("an Experience dashboard: every writer dual-writes", () => {
  let dashboardId: string;
  let gen: GenerateResponse;

  beforeAll(async () => {
    gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: PROMPT,
      requestId: "dx-gen",
    });
    dashboardId = gen.dashboardId;
  }, 60_000);

  it("generate: the head is a sealed version that round-trips, and the response carries the wire", async () => {
    const head = await headOf(dashboardId);
    expect(head.versionHash).toMatch(/^sha256:/);
    const exp = await getVersion(head.versionHash as string);
    expect(exp.versionHash).toBe(head.versionHash);
    expect(exp.parents).toEqual([]);
    expect(exp.intent.objective).toBe(PROMPT);
    expect(gen.blueprint).toBeDefined();
    expect(gen.inventory?.versionHash).toBe(head.versionHash);
    // Nothing server-side leaves on a served Blueprint: no provider, and not the generate prompt
    // (the intent) — the Blueprint is titled with the dashboard's own title.
    for (const forbidden of ["executionGraph", "scriptRef", "toolSchemaHash", PROMPT])
      expect(JSON.stringify(gen.blueprint)).not.toContain(forbidden);
  });

  it("a loom-ui setPlacement advances the head: parents = the old head, legacy columns reflect the move", async () => {
    const before = await headOf(dashboardId);
    const target = before.layout.components.find((c) => c.opaqueHandle !== undefined);
    if (target === undefined) throw new Error("no data widget");
    const res = await alice.json<{
      checkpointId: string;
      layout: PublicLayoutSchema;
      blueprint?: unknown;
    }>("PATCH", `/api/dashboards/${dashboardId}/layout`, {
      ops: [{ type: "setPlacement", nodeId: target.id, row: 41, column: 1 }],
      label: "moved",
    });
    expect(res.blueprint).toBeDefined();
    expect(JSON.stringify(res.blueprint)).not.toContain(PROMPT);
    const after = await headOf(dashboardId);
    expect(after.id).toBe(res.checkpointId);
    expect(after.versionHash).not.toBe(before.versionHash);
    expect((await getVersion(after.versionHash as string)).parents).toEqual([before.versionHash]);
    const moved = after.layout.components.find((c) => c.id === target.id);
    expect(moved?.position).toMatchObject({ x: 0, y: 40 });
    expect(res.layout.components.find((c) => c.id === target.id)?.position).toMatchObject({
      y: 40,
    });
  });

  it("a legacy LayoutOp is an operation too: parents = the old head", async () => {
    const before = await headOf(dashboardId);
    const target = before.layout.components.find((c) => c.opaqueHandle !== undefined);
    const res = await alice("PATCH", `/api/dashboards/${dashboardId}/layout`, {
      ops: [{ op: "configure", componentId: target?.id, config: {}, title: "Renamed" }],
      label: "retitle",
    });
    expect(res.status).toBe(200);
    const after = await headOf(dashboardId);
    expect((await getVersion(after.versionHash as string)).parents).toEqual([before.versionHash]);
    expect(after.layout.components.find((c) => c.id === target?.id)?.title).toBe("Renamed");
  });

  it("removing a widget another widget reads from succeeds; the legacy manifest keeps its node component-less, as legacy did", async () => {
    const head = await headOf(dashboardId);
    const dependent = head.manifest.nodes.find((n) => n.dependsOn.length > 0);
    if (dependent === undefined) throw new Error("the offline plan has no dependent node");
    const upstream = dependent.dependsOn[0] as string;
    const upstreamNode = head.manifest.nodes.find((n) => n.id === upstream);
    const res = await alice("PATCH", `/api/dashboards/${dashboardId}/layout`, {
      ops: [{ op: "remove", componentId: upstream }],
      label: "remove a dependency",
    });
    expect(res.status).toBe(200);
    const after = await headOf(dashboardId);
    expect(after.id).not.toBe(head.id);
    expect((await getVersion(after.versionHash as string)).parents).toEqual([head.versionHash]);
    // The widget is gone; its node stays for the dependent (legacy's stillNeeded shape).
    expect(after.layout.components.some((c) => c.id === upstream)).toBe(false);
    const kept = after.manifest.nodes.find((n) => n.id === upstream);
    expect(kept).toMatchObject({
      tool: upstreamNode?.tool,
      expectedSchemaHash: upstreamNode?.expectedSchemaHash,
      dependsOn: upstreamNode?.dependsOn,
    });
    expect(after.layout.components.some((c) => c.opaqueHandle === kept?.outputHandle)).toBe(false);
    // The filter catalogue no longer indexes the removed widget.
    expect(after.layout.filters?.byComponent ?? {}).not.toHaveProperty(upstream);
    // And the dependent still loads.
    const loaded = await hydrate(dashboardId, after.layout);
    const dep = loaded.results.find((r) => r.componentId === dependent.componentId);
    expect(dep?.status, dep?.error).toBe("SUCCESS");
  });

  it("restore: a new version whose parent is the previous head", async () => {
    const { checkpoints } = await alice.json<{ checkpoints: { id: string; seq: number }[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    const first = checkpoints[0];
    const before = await headOf(dashboardId);
    await alice.json("POST", `/api/dashboards/${dashboardId}/checkpoints/${first?.id}/restore`);
    const after = await headOf(dashboardId);
    expect(after.kind).toBe("restore");
    expect(after.versionHash).not.toBe(before.versionHash);
    const exp = await getVersion(after.versionHash as string);
    expect(exp.parents).toEqual([before.versionHash]);
    // The restored content is the first version's: the same tree and providers.
    const firstExp = await getVersion((await versionHashOf(first?.id as string)) as string);
    expect(exp.root).toEqual(firstExp.root);
    expect(exp.providers).toEqual(firstExp.providers);
  });

  it("fork: a fresh lineage on the new dashboard", async () => {
    const head = await headOf(dashboardId);
    const { dashboardId: forked } = await alice.json<{ dashboardId: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/checkpoints/${head.id}/fork`
    );
    const fh = await headOf(forked);
    const exp = await getVersion(fh.versionHash as string);
    expect(exp.parents).toEqual([]);
    expect(exp.experienceId).toBe(forked);
    expect(fh.layout.blueprintId).toBe(forked);
  });

  it("GET serves the head's wire; `?checkpointId=` previews a history entry of THIS dashboard only", async () => {
    const head = await headOf(dashboardId);
    const detail = await alice.json<DashboardDetail>("GET", `/api/dashboards/${dashboardId}`);
    expect(detail.blueprint?._tag).toBe("Blueprint");
    expect(detail.blueprint?.title).toBe(detail.dashboard?.title);
    expect(detail.inventory?.versionHash).toBe(head.versionHash);
    expect(detail.dashboard?.title).toEqual(expect.any(String));
    expect(detail.dashboard?.title).not.toContain(PROMPT);
    expect(detail.layout?.components.length).toBeGreaterThan(0); // the old web still reads it

    const { checkpoints } = await alice.json<{ checkpoints: CheckpointDetail[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    const first = checkpoints.find((c) => c.kind === "generate") as CheckpointDetail;
    expect(first.versionHash).toMatch(/^sha256:/);
    expect(first.versionHash).not.toBe(head.versionHash);
    const preview = await alice.json<DashboardDetail>(
      "GET",
      `/api/dashboards/${dashboardId}?checkpointId=${first.id}`
    );
    expect(preview.inventory?.versionHash).toBe(first.versionHash);
    expect(preview.layout).toEqual(detail.layout); // `layout` stays the head's

    const other = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "another dashboard entirely",
      requestId: "dx-other",
    });
    const foreign = (await headOf(other.dashboardId)).id;
    for (const id of [foreign, "ckpt_nope"]) {
      const res = await alice("GET", `/api/dashboards/${dashboardId}?checkpointId=${id}`);
      expect(res.status, id).toBe(404);
      expect(await res.text()).not.toContain('"blueprint"');
    }
  });

  it("publish: a checkpoint of the same version", async () => {
    const head = await headOf(dashboardId);
    await alice.json("POST", `/api/dashboards/${dashboardId}/publish`);
    const after = await headOf(dashboardId);
    expect(after.kind).toBe("publish");
    expect(after.versionHash).toBe(head.versionHash);
  });

  it("hydrate on the head answers SUCCESS for every handle with type-bearing values", async () => {
    const head = await headOf(dashboardId);
    const res = await hydrate(dashboardId, head.layout);
    expect(res.results.length).toBeGreaterThan(0);
    for (const r of res.results) {
      expect(r.status, `${r.componentId}: ${r.error ?? ""}`).toBe("SUCCESS");
      expect((r.data as { type?: unknown }).type).toEqual(expect.any(String));
    }
  });

  it("repairs only the head: a stale pin proceeds read-only for a share, and is re-pinned by the owner's load", async () => {
    const head = await headOf(dashboardId);
    const exp = await getVersion(head.versionHash as string);
    // Stale one provider's tool pin, as a backend deploy would.
    const [handle, spec] = Object.entries(exp.providers)[0] as [
      string,
      Experience["providers"][string],
    ];
    const graph = spec.executionGraph.map((s, i, all) =>
      i === all.length - 1 ? { ...s, toolSchemaHash: "sha256:stale-pin" } : s
    );
    const stale: Experience = {
      ...exp,
      versionHash: "",
      parents: [exp.versionHash],
      providers: { ...exp.providers, [handle]: { ...spec, executionGraph: graph } },
    };
    const staleCkpt = await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: "stale pin",
      layout: head.layout,
      manifest: head.manifest,
      experience: stale,
      fields: head.fields,
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
    const staleHash = await versionHashOf(staleCkpt.id);

    // A VIEWER on a live (review) share is read-only: report-and-proceed, nothing written.
    const { token } = await alice.json<{ token: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/share`,
      { mode: "live" }
    );
    const shared = (await (
      await fetch(`${serverUrl}/api/hydrate`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await login(serverUrl, "bob")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          batchId: "x-viewer",
          dashboardId,
          shareToken: token,
          requests: requestsOf(head.layout),
        }),
      })
    ).json()) as HydrationResponse;
    const sharedResult = shared.results.find((r) => r.opaqueHandle === handle);
    expect(sharedResult?.status).toBe("SUCCESS");
    expect((await headOf(dashboardId)).id).toBe(staleCkpt.id);

    // The owner's load on the head repairs: a `repair` checkpoint re-pins the provider.
    const owned = await hydrate(dashboardId, head.layout);
    expect(owned.results.find((r) => r.opaqueHandle === handle)?.status).toBe("REPAIRED");
    const repaired = await headOf(dashboardId);
    expect(repaired.kind).toBe("repair");
    const rexp = await getVersion(repaired.versionHash as string);
    expect(rexp.parents).toEqual([staleHash]);
    expect(rexp.providers[handle]?.executionGraph.at(-1)?.toolSchemaHash).toBe(
      spec.executionGraph.at(-1)?.toolSchemaHash
    );
  });
});

// Part H1: generation is ONE decision per plan, and the composition event names the version the
// checkpoint stores. Two generations of the SAME prompt are two executions with two decisions
// (the dashboard id re-keys the decision), never one served to the other.
describe("generate: one decision per plan, composed inside the execution", () => {
  it("generating the same prompt twice records two decisions; EXPERIENCE_COMPOSED names each head's blob", async () => {
    const ids: string[] = [];
    for (const requestId of ["dx-twice-a", "dx-twice-b"])
      ids.push(
        (
          await alice.json<GenerateResponse>("POST", "/api/generate", {
            prompt: "the same prompt, twice",
            requestId,
          })
        ).dashboardId
      );
    expect(new Set(ids).size).toBe(2);
    const decisions: string[] = [];
    for (const id of ids) {
      // The generate-dashboard flow runs as a child of the run-workflow spine: find it by the
      // dashboard id it was started with.
      const child = await pool.query<{ execution_id: string }>(
        `SELECT execution_id FROM events
          WHERE workflow_id = 'generate-dashboard' AND event_type = 'EXECUTION_STARTED'
            AND payload->'input'->>'blueprintId' = $1`,
        [id]
      );
      expect(child.rows, `${id}: one generate-dashboard execution`).toHaveLength(1);
      const rows = await pool.query<{ event_type: string; payload: Record<string, unknown> }>(
        "SELECT event_type, payload FROM events WHERE execution_id = $1 ORDER BY sequence",
        [child.rows[0]?.execution_id]
      );
      const decided = rows.rows.filter((r) => r.event_type === "DECISION_RECORDED");
      expect(decided, `${id}: one decision for the whole plan`).toHaveLength(1);
      decisions.push(String(decided[0]?.payload.decisionId));
      // No per-call steps were journaled for the model or the samples: they ran in the decision.
      expect(rows.rows.some((r) => r.event_type === "STEP_COMPLETED")).toBe(false);
      const composed = rows.rows.filter((r) => r.event_type === "EXPERIENCE_COMPOSED");
      expect(composed).toHaveLength(1);
      // The recorded ref is the blob `putVersion` wrote for THIS generation's bytes: it is in the
      // content store and decodes to the head's version. (It is not read back from
      // `experience_versions.content_ref`: two generations of one prompt are the same version, and
      // that row keeps the first writer's blob.)
      const head = await headOf(id);
      const ref = composed[0]?.payload.ref as { __loomContent: string };
      const bytes = await new PgContentStore(pool).get(ref);
      expect(bytes, `${id}: the recorded address is stored`).not.toBeNull();
      expect((decodeValue(bytes as Uint8Array) as Experience).versionHash).toBe(head.versionHash);
    }
    expect(decisions[0]).not.toBe(decisions[1]);
  }, 90_000);
});

// Spec §3.4 / Part H2: OUTPUT drift on the head. A reshaping script that no longer produces a value
// the widget's contract accepts is re-authored by the durable `repair-experience` flow (one
// decision around `reviseForDrift` over GenuiPlanner) and folded into a `repair` checkpoint. (The
// DEPENDENT-widget case, G4, is proved against the real planner in repair-experience/flow.test.ts:
// the offline model's canned repair for `inventory.levels` is a table, which a status widget's
// contract rejects, so it cannot repair that widget end to end.)
describe("output drift on the head repairs through repair-experience", () => {
  // A Kpi widget's script returning a BARS value: it fails the Kpi contract.
  const WRONG_SHAPE =
    '(() => ({ type: "bars", unit: "USD", bars: [{ label: "Gross", value: input.gross_cents / 100 }] }))()';
  let dashboardId: string;

  beforeAll(async () => {
    dashboardId = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "output drift repair",
        requestId: "dx-output-drift",
      })
    ).dashboardId;
  }, 60_000);

  it("a widget whose script returns the wrong shape is REPAIRED into a repair checkpoint, and then serves", async () => {
    const head = await headOf(dashboardId);
    const exp = await getVersion(head.versionHash as string);
    const component = head.layout.components.find((c) => c.id === "revenue_summary");
    const handle = component?.opaqueHandle;
    if (handle === undefined) throw new Error("the offline plan has no revenue_summary widget");
    const spec = exp.providers[handle] as Experience["providers"][string];

    const wrongRef = await new PgContentStore(pool).put(new TextEncoder().encode(WRONG_SHAPE));
    const drifting: Experience = {
      ...exp,
      versionHash: "",
      parents: [exp.versionHash],
      providers: {
        ...exp.providers,
        [handle]: {
          ...spec,
          reshaping: { engine: "QuickJS", scriptRef: wrongRef.__loomContent },
        },
      },
    };
    const wrongCkpt = await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: "wrong-shape script",
      layout: head.layout,
      manifest: head.manifest,
      experience: drifting,
      fields: head.fields,
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
    const wrongHash = await versionHashOf(wrongCkpt.id);

    const owned = await hydrate(dashboardId, head.layout);
    expect(owned.results.find((r) => r.opaqueHandle === handle)?.status).toBe("REPAIRED");
    const repaired = await headOf(dashboardId);
    expect(repaired.kind).toBe("repair");
    const rexp = await getVersion(repaired.versionHash as string);
    // ONE new version of the drifting head, whose provider now runs a different (proven) script.
    expect(rexp.parents).toEqual([wrongHash]);
    const repairedRef = rexp.providers[handle]?.reshaping.scriptRef;
    expect(repairedRef).toBeDefined();
    expect(repairedRef).not.toBe(wrongRef.__loomContent);
    // The repair ran as the durable repair-experience flow: one decision, one composition event.
    const events = await pool.query<{ event_type: string }>(
      `SELECT event_type FROM events WHERE workflow_id = 'repair-experience'
        AND event_type IN ('DECISION_RECORDED', 'EXPERIENCE_COMPOSED')`
    );
    expect(events.rows.map((r) => r.event_type).sort()).toContain("EXPERIENCE_COMPOSED");
    // And the repaired head serves.
    const again = await hydrate(dashboardId, head.layout);
    expect(again.results.find((r) => r.opaqueHandle === handle)?.status).toBe("SUCCESS");
  }, 60_000);
});

// Decision 12 (binding ruling): only the head loaded by the OWNER or an EDITOR repairs. Any review or
// snapshot share (however its token arrives), a public page (even of the head), a preview — none
// writes a repair checkpoint or notifies; each proceeds past the drift.
describe("who may repair the head", () => {
  let baseUrl: string;
  let bobToken: string;
  let dashboardId: string;

  beforeAll(async () => {
    baseUrl = serverUrl;
    bobToken = await login(baseUrl, "bob");
    dashboardId = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "who may repair",
        requestId: "dx-who-repairs",
      })
    ).dashboardId;
  }, 60_000);

  /** Stale one provider's tool pin on a new head, as a backend deploy would. */
  async function stalePin(): Promise<{ handle: string; staleId: string }> {
    const head = await headOf(dashboardId);
    const exp = await getVersion(head.versionHash as string);
    const [handle, spec] = Object.entries(exp.providers)[0] as [
      string,
      Experience["providers"][string],
    ];
    const graph = spec.executionGraph.map((s, i, all) =>
      i === all.length - 1 ? { ...s, toolSchemaHash: "sha256:stale-pin" } : s
    );
    const stale = await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: "stale pin",
      layout: head.layout,
      manifest: head.manifest,
      experience: {
        ...exp,
        versionHash: "",
        parents: [exp.versionHash],
        providers: { ...exp.providers, [handle]: { ...spec, executionGraph: graph } },
      },
      fields: head.fields,
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
    return { handle, staleId: stale.id };
  }
  const repairNotices = async (): Promise<number> =>
    (
      await alice.json<{ notifications: { type: string; payload: { dashboardId?: string } }[] }>(
        "GET",
        "/api/notifications"
      )
    ).notifications.filter(
      (n) => n.type === "drift_repaired" && n.payload.dashboardId === dashboardId
    ).length;
  const hydrateAs = (token: string, share: string, body: object = {}) =>
    fetch(`${baseUrl}/api/hydrate`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-share-token": share,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const share = async (req: object) =>
    (await alice.json<{ token: string }>("POST", `/api/dashboards/${dashboardId}/share`, req))
      .token;

  it("a REVIEW share with its token only in the header proceeds and writes nothing", async () => {
    const { handle, staleId } = await stalePin();
    const notices = await repairNotices();
    const token = await share({ mode: "live", access: "review" });
    const head = await headOf(dashboardId);
    const res = await hydrateAs(bobToken, token, {
      batchId: "x-review",
      dashboardId,
      requests: requestsOf(head.layout),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as HydrationResponse;
    expect(body.results.find((r) => r.opaqueHandle === handle)?.status).toBe("SUCCESS");
    expect((await headOf(dashboardId)).id).toBe(staleId); // no repair checkpoint
    expect(await repairNotices()).toBe(notices); // no drift_repaired notification
  });

  it("a public page of the head proceeds and writes nothing", async () => {
    const { handle } = await stalePin();
    const pub = await alice.json<{ publicToken: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/publish`
    );
    const head = await headOf(dashboardId); // the publish checkpoint: the head, stale pin
    expect(head.kind).toBe("publish");
    const notices = await repairNotices();
    const res = await fetch(`${baseUrl}/api/public/pages/${pub.publicToken}/hydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests: requestsOf(head.layout) }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as HydrationResponse;
    expect(body.results.find((r) => r.opaqueHandle === handle)?.status).toBe("SUCCESS");
    expect((await headOf(dashboardId)).id).toBe(head.id);
    expect(await repairNotices()).toBe(notices);
  });

  it("an EDIT share on the head repairs, as the owner does", async () => {
    const { handle, staleId } = await stalePin();
    const token = await share({ mode: "live", access: "edit" });
    const head = await headOf(dashboardId);
    const res = await hydrateAs(bobToken, token, {
      batchId: "x-edit",
      dashboardId,
      requests: requestsOf(head.layout),
    });
    const body = (await res.json()) as HydrationResponse;
    expect(body.results.find((r) => r.opaqueHandle === handle)?.status).toBe("REPAIRED");
    const repaired = await headOf(dashboardId);
    expect(repaired.kind).toBe("repair");
    expect(repaired.id).not.toBe(staleId);
  });

  it("a review token of THIS dashboard beside the id of one the caller OWNS is refused (403), and repairs nothing", async () => {
    const { staleId } = await stalePin();
    const notices = await repairNotices();
    const token = await share({ mode: "live", access: "review" });
    const bobs = (
      await (
        await fetch(`${baseUrl}/api/generate`, {
          method: "POST",
          headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
          body: JSON.stringify({ prompt: "bob's own", requestId: "dx-bob-own" }),
        })
      ).json()
    ).dashboardId as string;
    const head = await headOf(dashboardId);
    const res = await fetch(`${baseUrl}/api/hydrate`, {
      method: "POST",
      headers: { authorization: `Bearer ${bobToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        batchId: "x-confused",
        dashboardId: bobs, // Bob OWNS this one…
        shareToken: token, // …and holds only a review token for alice's
        requests: requestsOf(head.layout),
      }),
    });
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).not.toContain('"results"');
    expect((await headOf(dashboardId)).id).toBe(staleId); // no repair on alice's dashboard
    expect(await repairNotices()).toBe(notices);
  });

  it("the owner on the head repairs", async () => {
    const { handle } = await stalePin();
    const head = await headOf(dashboardId);
    const owned = await hydrate(dashboardId, head.layout);
    expect(owned.results.find((r) => r.opaqueHandle === handle)?.status).toBe("REPAIRED");
    expect((await headOf(dashboardId)).kind).toBe("repair");
  });
});

// Review P2-A: the compat `layout` is the HEAD's legacy layout (with the owner's user render defs)
// — edit rights only. A SNAPSHOT recipient holds a frozen checkpoint and is served only that one:
// not the live head, not another checkpoint of the dashboard.
describe("what a viewer's dashboard detail carries", () => {
  let dashboardId: string;
  let bobToken: string;
  let frozenId: string;
  let frozenHash: string;
  let snapToken: string;
  const detailAs = (token: string, share: string, query = "") =>
    fetch(`${serverUrl}/api/dashboards/${dashboardId}${query}`, {
      headers: { authorization: `Bearer ${token}`, "x-share-token": share },
    });
  const shareTok = async (req: object) =>
    (await alice.json<{ token: string }>("POST", `/api/dashboards/${dashboardId}/share`, req))
      .token;

  beforeAll(async () => {
    bobToken = await login(serverUrl, "bob");
    dashboardId = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "viewer detail reads",
        requestId: "dx-viewer-detail",
      })
    ).dashboardId;
    snapToken = await shareTok({ mode: "snapshot" });
    const row = (
      await pool.query<{ checkpoint_id: string; snapshot_id: string }>(
        "SELECT checkpoint_id, snapshot_id FROM app.share_links WHERE token = $1",
        [snapToken]
      )
    ).rows[0];
    frozenId = row.checkpoint_id;
    frozenHash = (await versionHashOf(frozenId)) as string;
    // a scope Bob (EMEA) covers, so the token grants him the review seat
    await pool.query("UPDATE app.snapshots SET scope_regions = $2 WHERE id = $1", [
      row.snapshot_id,
      ["EMEA"],
    ]);
    // The head moves on after the snapshot was taken.
    const head = await headOf(dashboardId);
    const exp = await getVersion(head.versionHash as string);
    await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: "after the snapshot",
      layout: head.layout,
      manifest: head.manifest,
      experience: { ...exp, versionHash: "", parents: [exp.versionHash] },
      fields: head.fields,
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
  }, 60_000);

  it("a snapshot recipient gets ONLY the frozen checkpoint's wire and no `layout`", async () => {
    const head = await headOf(dashboardId);
    expect(head.id).not.toBe(frozenId);
    const res = await detailAs(bobToken, snapToken);
    expect(res.status).toBe(200);
    const body = (await res.json()) as DashboardDetail;
    expect(body.access).toBe("review");
    expect(body.inventory?.versionHash).toBe(frozenHash); // not the head's
    expect(body.inventory?.versionHash).not.toBe(head.versionHash);
    expect(body.layout).toBeUndefined();
    // Naming its own checkpoint is fine; any other checkpoint (the head's included) is refused.
    expect((await detailAs(bobToken, snapToken, `?checkpointId=${frozenId}`)).status).toBe(200);
    for (const id of [head.id, "ckpt_nope"]) {
      const other = await detailAs(bobToken, snapToken, `?checkpointId=${id}`);
      expect(other.status, id).toBe(404);
      const text = await other.text();
      expect(text).not.toContain('"blueprint"');
      expect(text).not.toContain('"layout"');
    }
  });

  it("a review (live) recipient gets the head's wire, history previews, and no `layout`; an editor keeps `layout`", async () => {
    const head = await headOf(dashboardId);
    const review = await shareTok({ mode: "live", access: "review" });
    const body = (await (await detailAs(bobToken, review)).json()) as DashboardDetail;
    expect(body.access).toBe("review");
    expect(body.inventory?.versionHash).toBe(head.versionHash);
    expect(body.layout).toBeUndefined();
    const preview = await detailAs(bobToken, review, `?checkpointId=${frozenId}`);
    expect(preview.status).toBe(200);
    const pbody = (await preview.json()) as DashboardDetail;
    expect(pbody.inventory?.versionHash).toBe(frozenHash);
    expect(pbody.layout).toBeUndefined();

    const edit = await shareTok({ mode: "live", access: "edit" });
    const editor = (await (await detailAs(bobToken, edit)).json()) as DashboardDetail;
    expect(editor.access).toBe("edit");
    expect(editor.layout?.components.length).toBeGreaterThan(0);
    const owner = await alice.json<DashboardDetail>("GET", `/api/dashboards/${dashboardId}`);
    expect(owner.layout?.components.length).toBeGreaterThan(0);
  });
});

// Review round 2 (P2-1/2/3): the snapshot constraint is carried by the request's RESOLVED access,
// not per route. A snapshot token — in the body, the X-Share-Token header or `?share=` — reaches
// the frozen checkpoint on every content route and nothing of the live head: a marker planted in
// the head AFTER the snapshot is frozen must never appear in a response.
describe("a snapshot recipient never reaches the live head, whichever route or token carrier", () => {
  const HEAD_ONLY = `HEADONLY-${Date.now().toString(36)}-okapi`;
  let dashboardId: string;
  let bobToken: string;
  let snapToken: string;
  let frozenId: string;
  let headId: string;
  const dashPath = (rest: string) => `/api/dashboards/${dashboardId}${rest}`;
  type Carrier = "header" | "query" | "body";
  const CARRIERS: Carrier[] = ["header", "query", "body"];
  /** One request as Bob, carrying the snapshot token the given way (a body carrier needs a POST body). */
  const call = (
    carrier: Carrier,
    method: string,
    pathname: string,
    body: Record<string, unknown> = {},
    token = snapToken
  ) => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${bobToken}`,
      "content-type": "application/json",
      ...(carrier === "header" && { "x-share-token": token }),
    };
    const url = `${serverUrl}${pathname}${
      carrier === "query" ? `${pathname.includes("?") ? "&" : "?"}share=${token}` : ""
    }`;
    return fetch(url, {
      method,
      headers,
      ...(method !== "GET" && {
        body: JSON.stringify(carrier === "body" ? { ...body, shareToken: token } : body),
      }),
    });
  };
  const bodyOf = async (res: Response) => res.text();

  beforeAll(async () => {
    bobToken = await login(serverUrl, "bob");
    dashboardId = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "snapshot constraint on every route",
        requestId: "dx-snapshot-routes",
      })
    ).dashboardId;
    snapToken = (
      await alice.json<{ token: string }>("POST", dashPath("/share"), { mode: "snapshot" })
    ).token;
    const row = (
      await pool.query<{ checkpoint_id: string; snapshot_id: string }>(
        "SELECT checkpoint_id, snapshot_id FROM app.share_links WHERE token = $1",
        [snapToken]
      )
    ).rows[0];
    frozenId = row.checkpoint_id;
    await pool.query("UPDATE app.snapshots SET scope_regions = $2 WHERE id = $1", [
      row.snapshot_id,
      ["EMEA"],
    ]);
    // The head moves on after the freeze, carrying content the frozen checkpoint never had.
    const head = await headOf(dashboardId);
    const exp = await getVersion(head.versionHash as string);
    const saved = await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: `after the snapshot ${HEAD_ONLY}`,
      editorLabel: HEAD_ONLY,
      layout: { ...head.layout, title: HEAD_ONLY },
      manifest: head.manifest,
      experience: { ...exp, versionHash: "", parents: [exp.versionHash] },
      fields: { ...head.fields, title: HEAD_ONLY },
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
    headId = saved.id;
    expect(headId).not.toBe(frozenId);
  }, 60_000);

  it("sanity: the live head DOES carry the marker for the owner", async () => {
    expect(await bodyOf(await alice("GET", dashPath("")))).toContain(HEAD_ONLY);
  });

  for (const carrier of CARRIERS) {
    describe(`token via ${carrier}`, () => {
      it("GET /api/a2ui/dashboards/:id serves the frozen checkpoint, never the head", async () => {
        const res = await call(carrier, "GET", `/api/a2ui/dashboards/${dashboardId}`);
        // a body carrier has no body on a GET: it falls back to nothing, which is no access at all
        if (carrier === "body") return expect([403, 404]).toContain(res.status);
        expect(res.status).toBe(200);
        expect(await bodyOf(res)).not.toContain(HEAD_ONLY);
      });

      it("POST /api/a2ui/dashboards/:id/action is refused (404)", async () => {
        const res = await call(carrier, "POST", `/api/a2ui/dashboards/${dashboardId}/action`, {
          version: "v0.9",
        });
        expect(res.status).toBe(carrier === "body" ? 403 : 404);
        expect(await bodyOf(res)).not.toContain(HEAD_ONLY);
      });

      it("POST /api/hydrate is 404 for a snapshot recipient: never the head, never live data", async () => {
        const frozen = await getCheckpoint(frozenId);
        const requests = requestsOf((frozen as NonNullable<typeof frozen>).layout);
        expect(requests.length).toBeGreaterThan(0);
        for (const checkpointId of [undefined, headId, frozenId, "ckpt_nope"]) {
          const res = await call(carrier, "POST", "/api/hydrate", {
            batchId: `snap-${carrier}`,
            dashboardId,
            ...(checkpointId !== undefined && { checkpointId }),
            requests,
          });
          expect(res.status, String(checkpointId)).toBe(404);
          expect(await bodyOf(res)).not.toContain(HEAD_ONLY);
        }
      });

      it("GET /checkpoints lists only the frozen checkpoint, with no `layout` and no head label", async () => {
        const res = await call(carrier, "GET", dashPath("/checkpoints"));
        if (carrier === "body") return expect([403, 404]).toContain(res.status);
        expect(res.status).toBe(200);
        const text = await bodyOf(res);
        expect(text).not.toContain(HEAD_ONLY);
        const { checkpoints } = JSON.parse(text) as { checkpoints: CheckpointDetail[] };
        expect(checkpoints.map((c) => c.id)).toEqual([frozenId]);
        expect(checkpoints.every((c) => c.layout === undefined)).toBe(true);
      });

      it("GET /agent-surface, GET /chat and GET /experiments are 404", async () => {
        if (carrier === "body") return; // GETs carry no body
        for (const rest of ["/agent-surface", "/chat", "/experiments"]) {
          const res = await call(carrier, "GET", dashPath(rest));
          expect(res.status, rest).toBe(404);
          expect(await bodyOf(res)).not.toContain(HEAD_ONLY);
        }
      });

      it("POST /ask and POST /respond are 404", async () => {
        for (const rest of ["/ask", "/respond"]) {
          const res = await call(carrier, "POST", dashPath(rest), {
            question: "what is in the head?",
            executionId: "exec_x",
          });
          // (only /api/hydrate reads a body token: elsewhere a body carrier is no access at all)
          expect(res.status, rest).toBe(carrier === "body" ? 403 : 404);
        }
      });

      it("comments stay open to a snapshot recipient (reviewers comment; comments are user-authored)", async () => {
        if (carrier === "body") return;
        const posted = await call(carrier, "POST", dashPath("/comments"), {
          body: `looks right ${carrier}`,
        });
        expect(posted.status).toBe(200);
        const listed = await call(carrier, "GET", dashPath("/comments"));
        expect(listed.status).toBe(200);
        expect(await bodyOf(listed)).toContain(`looks right ${carrier}`);
      });
    });
  }

  // Review round 3 (P1): a frozen view is never live. The snapshot's STORED data is replaced by a
  // value the providers would never produce; the A2UI view must carry it (the stored data) and the
  // live owner's view must not (it hydrates the providers).
  it("GET /api/a2ui/dashboards/:id serves the snapshot's STORED data, never live provider output", async () => {
    const row = (
      await pool.query<{ snapshot_id: string; data: Record<string, unknown> }>(
        "SELECT l.snapshot_id, s.data FROM app.share_links l JOIN app.snapshots s ON s.id = l.snapshot_id WHERE l.token = $1",
        [snapToken]
      )
    ).rows[0];
    const handles = Object.keys(row.data);
    expect(handles.length).toBeGreaterThan(0);
    const tampered = Object.fromEntries(
      handles.map((h) => [h, { type: "metric", value: 3133731337, unit: "u", label: "frozen" }])
    );
    await pool.query("UPDATE app.snapshots SET data = $2 WHERE id = $1", [
      row.snapshot_id,
      JSON.stringify(tampered),
    ]);
    try {
      const frozenRes = await call("header", "GET", `/api/a2ui/dashboards/${dashboardId}`);
      expect(frozenRes.status).toBe(200);
      expect(await bodyOf(frozenRes)).toContain("3133731337");
      const live = await bodyOf(await alice("GET", `/api/a2ui/dashboards/${dashboardId}`));
      expect(live).not.toContain("3133731337");
    } finally {
      await pool.query("UPDATE app.snapshots SET data = $2 WHERE id = $1", [
        row.snapshot_id,
        JSON.stringify(row.data),
      ]);
    }
  });

  // Final round (P3-c): the detail's `meta.title` is the frozen checkpoint's, not a later rename of
  // the live dashboard row.
  it("GET /api/dashboards/:id serves the snapshot-time title, never a later rename", async () => {
    const RENAMED = "RENAMED-AFTER-SNAPSHOT-7f3a";
    const before = (
      await pool.query<{ title: string }>("SELECT title FROM app.dashboards WHERE id = $1", [
        dashboardId,
      ])
    ).rows[0].title;
    await pool.query("UPDATE app.dashboards SET title = $2 WHERE id = $1", [dashboardId, RENAMED]);
    try {
      const frozenRes = await call("header", "GET", dashPath(""));
      expect(frozenRes.status).toBe(200);
      const detail = (await frozenRes.json()) as { meta: { title: string } };
      expect(detail.meta.title).not.toBe(RENAMED);
      expect(detail.meta.title).not.toBe(HEAD_ONLY);
      expect(
        ((await alice.json("GET", dashPath(""))) as { meta: { title: string } }).meta.title
      ).toBe(RENAMED);
    } finally {
      await pool.query("UPDATE app.dashboards SET title = $2 WHERE id = $1", [dashboardId, before]);
    }
  });

  // Review round 3 (P2): a snapshot seat in the live SSE audience gets NO live frame (an
  // allowlist admits comment frames only; sse.test.ts covers the comment_added delivery, the route
  // itself tells only the owner). Bob holds a snapshot seat on `dashboardId` and a live review seat
  // on a second dashboard: ONE stream, the same frames pushed on both.
  it("SSE /api/events: a snapshot seat receives no live frame; a live review seat on another dashboard does", async () => {
    const liveDash = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "a live dashboard bob reviews",
        requestId: "dx-snapshot-sse-live",
      })
    ).dashboardId;
    const liveTok = (
      await alice.json<{ token: string }>("POST", `/api/dashboards/${liveDash}/share`, {
        mode: "live",
        access: "review",
      })
    ).token;
    const asBobLive = await fetch(`${serverUrl}/api/dashboards/${liveDash}`, {
      headers: { authorization: `Bearer ${bobToken}`, "x-share-token": liveTok },
    });
    expect(asBobLive.status).toBe(200);
    expect((await call("header", "GET", dashPath("/checkpoints"))).status).toBe(200); // seated

    const ctrl = new AbortController();
    let buf = "";
    void (async () => {
      try {
        const r = await fetch(`${serverUrl}/api/events?token=${bobToken}`, { signal: ctrl.signal });
        const reader = (r.body as ReadableStream<Uint8Array>).getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
        }
      } catch {
        // aborted
      }
    })();
    const until = async (cond: () => boolean) => {
      const deadline = Date.now() + 15_000;
      while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    };
    const kindsOf = (id: string) =>
      buf
        .split("\n\n")
        .filter((f) => f.includes(`"dashboardId":"${id}"`))
        .map((f) => /"kind":"(\w+)"/.exec(f)?.[1]);
    try {
      await until(() => buf.includes('"hello"'));
      // the snapshot dashboard first, the live one last: the live frames arriving means the
      // snapshot dashboard's (absent) ones had every chance to arrive before.
      for (const id of [dashboardId, liveDash]) {
        const moved = await alice("PATCH", `/api/dashboards/${id}/layout`, {
          ops: [{ op: "move", componentId: "revenue_summary", x: 0, y: 41 }],
          label: "move for sse",
        });
        expect(moved.status).toBe(200);
        const refined = await alice("POST", `/api/dashboards/${id}/refine`, {
          prompt: "focus on the EMEA region",
          requestId: `sse-refine-${id}`,
        });
        expect(refined.status, await refined.clone().text()).toBe(200);
      }
      await until(
        () =>
          kindsOf(liveDash).includes("checkpoint_created") &&
          kindsOf(liveDash).includes("chat_message")
      );
      expect(kindsOf(liveDash)).toContain("checkpoint_created"); // not vacuous
      expect(kindsOf(liveDash)).toContain("chat_message");
      for (const kind of ["checkpoint_created", "chat_message", "agent_surface"])
        expect(kindsOf(dashboardId), kind).not.toContain(kind);
    } finally {
      ctrl.abort();
    }
  }, 90_000);

  it("the owner and an editor keep the head, the history and `layout`", async () => {
    const history = await alice.json<{ checkpoints: CheckpointDetail[] }>(
      "GET",
      dashPath("/checkpoints")
    );
    expect(history.checkpoints.map((c) => c.id)).toContain(headId);
    expect(history.checkpoints.every((c) => c.layout !== undefined)).toBe(true);
    const edit = (
      await alice.json<{ token: string }>("POST", dashPath("/share"), {
        mode: "live",
        access: "edit",
      })
    ).token;
    const asEditor = await call("header", "GET", dashPath("/checkpoints"), {}, edit);
    const eh = (await asEditor.json()) as { checkpoints: CheckpointDetail[] };
    expect(eh.checkpoints.map((c) => c.id)).toContain(headId);
    expect(eh.checkpoints.every((c) => c.layout !== undefined)).toBe(true);
    // A live REVIEW recipient is not frozen: the full history, but no `layout`.
    const review = (
      await alice.json<{ token: string }>("POST", dashPath("/share"), {
        mode: "live",
        access: "review",
      })
    ).token;
    const asReviewer = await call("query", "GET", dashPath("/checkpoints"), {}, review);
    const rh = (await asReviewer.json()) as { checkpoints: CheckpointDetail[] };
    expect(rh.checkpoints.map((c) => c.id)).toContain(headId);
    expect(rh.checkpoints.every((c) => c.layout === undefined)).toBe(true);
  });
});

// Retention (final review I2): a deleted dashboard's versions and blobs go with it — including the
// private generate prompt inside `intent.objective` — unless another dashboard still references
// them (a fork shares its source's reshape scripts).
describe("deleting a dashboard deletes what only it referenced", () => {
  // Unique per run: content-addressed blobs outlive a test database's app-table reset.
  const PRIVATE = `a private prompt about the retention okapi ${Date.now()}`;
  const blobsContaining = async (text: string): Promise<number> =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*) AS n FROM app.content_blobs WHERE position(convert_to($1, 'UTF8') in bytes) > 0",
          [text]
        )
      ).rows[0].n
    );
  const versionsOf = async (hashes: string[]): Promise<number> =>
    Number(
      (
        await pool.query<{ n: string }>(
          "SELECT count(*) AS n FROM app.experience_versions WHERE version_hash = ANY($1)",
          [hashes]
        )
      ).rows[0].n
    );
  const scriptRefsOf = async (hash: string): Promise<string[]> =>
    Object.values((await getVersion(hash)).providers)
      .filter((p) => p.reshaping.engine === "QuickJS")
      .map((p) => p.reshaping.scriptRef);
  const blobExists = async (address: string): Promise<boolean> =>
    (await pool.query("SELECT 1 FROM app.content_blobs WHERE address = $1", [address])).rowCount ===
    1;

  it("delete A alone: A's versions and blobs are gone, and the prompt is nowhere in the store", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: PRIVATE,
      requestId: "dx-retention-alone",
    });
    const moved = await alice.json<{ checkpointId: string }>(
      "PATCH",
      `/api/dashboards/${gen.dashboardId}/layout`,
      { ops: [{ op: "move", componentId: "revenue_summary", x: 0, y: 30 }], label: "move" }
    );
    const hashes = [
      (await headOf(gen.dashboardId)).versionHash as string,
      (await versionHashOf(moved.checkpointId)) as string,
    ];
    const scripts = await scriptRefsOf(hashes[0]);
    expect(await blobsContaining(PRIVATE)).toBeGreaterThan(0); // not vacuous
    expect((await alice("DELETE", `/api/dashboards/${gen.dashboardId}`)).status).toBe(200);
    expect(await versionsOf(hashes)).toBe(0);
    expect(await blobsContaining(PRIVATE)).toBe(0);
    // Its scripts too, unless another version still names them.
    for (const ref of scripts) {
      const others = await pool.query(
        "SELECT 1 FROM app.experience_refs WHERE blob_address = $1 LIMIT 1",
        [ref]
      );
      expect(await blobExists(ref)).toBe(others.rowCount === 1);
    }
  });

  it("delete A where B forked from A: B is intact (its versions, its blobs, the scripts it shares)", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: `forked source ${Date.now()}`,
      requestId: "dx-retention-fork",
    });
    const a = gen.dashboardId;
    const aHead = await headOf(a);
    const { dashboardId: b } = await alice.json<{ dashboardId: string }>(
      "POST",
      `/api/dashboards/${a}/checkpoints/${aHead.id}/fork`
    );
    const bHash = (await headOf(b)).versionHash as string;
    const bScripts = await scriptRefsOf(bHash);
    expect((await alice("DELETE", `/api/dashboards/${a}`)).status).toBe(200);
    expect(await versionsOf([aHead.versionHash as string])).toBe(0);
    expect(await versionsOf([bHash])).toBe(1);
    experienceBlobs.clearMemory(); // B's version must still read from Postgres
    expect((await getVersion(bHash)).versionHash).toBe(bHash);
    for (const ref of bScripts) expect(await blobExists(ref)).toBe(true);
    const hydrated = await hydrate(b, (await headOf(b)).layout);
    for (const r of hydrated.results) expect(r.status, r.componentId).toBe("SUCCESS");
  });

  it("a version written before refs existed gets them from the boot backfill", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "refs backfilled",
      requestId: "dx-retention-backfill",
    });
    const hash = (await headOf(gen.dashboardId)).versionHash as string;
    const before = (
      await pool.query("SELECT blob_address FROM app.experience_refs WHERE version_hash = $1", [
        hash,
      ])
    ).rowCount;
    await pool.query("DELETE FROM app.experience_refs WHERE version_hash = $1", [hash]);
    await pool.query(
      "UPDATE app.experience_versions SET refs_recorded_at = NULL WHERE version_hash = $1",
      [hash]
    ); // as a row written before refs existed
    expect(await backfillExperienceRefs()).toBeGreaterThan(0);
    const after = (
      await pool.query("SELECT blob_address FROM app.experience_refs WHERE version_hash = $1", [
        hash,
      ])
    ).rowCount;
    expect(after).toBe(before);
  });

  it("a checkpoint write racing its dashboard's deletion answers 404 and leaves no version or prompt behind", async () => {
    const marker = `racing write ${Date.now()}`;
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a racing write",
      requestId: `dx-race-${Date.now()}`,
    });
    const head = await headOf(gen.dashboardId);
    const exp = await getVersion(head.versionHash as string);
    expect((await alice("DELETE", `/api/dashboards/${gen.dashboardId}`)).status).toBe(200);
    // The writer put its version, then found the dashboard gone.
    await expect(
      saveCheckpoint({
        dashboardId: gen.dashboardId,
        kind: "prompt",
        label: "late",
        layout: head.layout,
        manifest: head.manifest,
        experience: {
          ...exp,
          versionHash: "",
          parents: [],
          intent: { objective: marker, source: "user" },
        },
        fields: head.fields,
        expectedHeadId: head.id,
      })
    ).rejects.toMatchObject({ status: 404 });
    expect(await blobsContaining(marker)).toBe(0);
    expect(
      (
        await pool.query("SELECT 1 FROM app.experience_versions WHERE dashboard_id = $1", [
          gen.dashboardId,
        ])
      ).rowCount
    ).toBe(0);
  });

  it("a pre-existing orphan (a version of a deleted dashboard, no checkpoint) is swept", async () => {
    const marker = `swept orphan ${Date.now()}`;
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "an orphan's source",
      requestId: `dx-orphan-${Date.now()}`,
    });
    const exp = await getVersion((await headOf(gen.dashboardId)).versionHash as string);
    // As if a crash hit between putting the version and committing its checkpoint, for a
    // dashboard that has since been deleted.
    const orphan = await putVersion(`dash_gone_${Date.now()}`, {
      ...exp,
      versionHash: "",
      parents: [],
      intent: { objective: marker, source: "user" },
    });
    expect(await blobsContaining(marker)).toBeGreaterThan(0);
    // Younger than the grace period: an in-flight writer may still commit it — left alone.
    await sweepOrphanVersions();
    expect(await versionsOf([orphan.versionHash])).toBe(1);
    // Past the grace period: collected.
    await pool.query(
      "UPDATE app.experience_versions SET created_at = now() - interval '2 hours' WHERE version_hash = $1",
      [orphan.versionHash]
    );
    await sweepOrphanVersions();
    expect(await versionsOf([orphan.versionHash])).toBe(0);
    expect(await blobsContaining(marker)).toBe(0);
    // A live dashboard's versions are untouched.
    expect(await versionsOf([exp.versionHash])).toBe(1);
  });

  it("a writer whose shared version row vanishes between its put and its checkpoint insert re-puts it and commits", async () => {
    // B (a fork/restore sharing hash H with a deleted dashboard) put H as a no-op; then A's
    // retention collected H before B's INSERT. Simulated in Postgres: a one-shot trigger deletes
    // the version (refs, row, bytes) inside B's transaction just before its checkpoint insert.
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "interleaved writer",
      requestId: `dx-interleave-${Date.now()}`,
    });
    const head = await headOf(gen.dashboardId);
    const exp = await getVersion(head.versionHash as string);
    const label = `interleave-${Date.now()}`;
    await pool.query(`
      -- One-shot across B's rolled-back attempt: a sequence is not transactional.
      DROP SEQUENCE IF EXISTS app.itest_interleave_shots;
      CREATE SEQUENCE app.itest_interleave_shots;
      CREATE OR REPLACE FUNCTION app.itest_interleave() RETURNS trigger AS $$
      DECLARE ref text;
      BEGIN
        IF NEW.label LIKE 'interleave-%' AND NEW.version_hash IS NOT NULL
           AND nextval('app.itest_interleave_shots') = 1 THEN
          SELECT content_ref INTO ref FROM app.experience_versions WHERE version_hash = NEW.version_hash;
          DELETE FROM app.experience_versions WHERE version_hash = NEW.version_hash;
          DELETE FROM app.content_blobs b WHERE b.address = ref
            AND NOT EXISTS (SELECT 1 FROM app.experience_refs r WHERE r.blob_address = b.address)
            AND NOT EXISTS (SELECT 1 FROM app.experience_versions v WHERE v.content_ref = b.address);
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS itest_interleave ON app.checkpoints;
      CREATE TRIGGER itest_interleave BEFORE INSERT ON app.checkpoints
        FOR EACH ROW EXECUTE FUNCTION app.itest_interleave();
    `);
    try {
      const saved = await saveCheckpoint({
        dashboardId: gen.dashboardId,
        kind: "visual",
        label,
        layout: head.layout,
        manifest: head.manifest,
        experience: {
          ...exp,
          versionHash: "",
          parents: [exp.versionHash],
          intent: { objective: label, source: "user" },
        },
        fields: head.fields,
        parentCheckpointId: head.id,
        expectedHeadId: head.id,
      });
      const hash = (await versionHashOf(saved.id)) as string;
      expect(hash).toMatch(/^sha256:/);
      expect((await getVersion(hash)).intent.objective).toBe(label); // row, refs and bytes are back
      // The interleave really happened: the trigger fired on the first attempt AND the retry.
      const shots = await pool.query<{ n: string }>(
        "SELECT last_value AS n FROM app.itest_interleave_shots"
      );
      expect(Number(shots.rows[0].n)).toBe(2);
    } finally {
      await pool.query(
        "DROP TRIGGER IF EXISTS itest_interleave ON app.checkpoints; DROP FUNCTION IF EXISTS app.itest_interleave(); DROP SEQUENCE IF EXISTS app.itest_interleave_shots; DROP TABLE IF EXISTS app.itest_interleave_done;"
      );
    }
  });

  it("the backfill records refs per blob (a missing script is skipped), once per version", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "backfill per ref",
      requestId: `dx-backfill-per-ref-${Date.now()}`,
    });
    const exp = await getVersion((await headOf(gen.dashboardId)).versionHash as string);
    const [handle, spec] = Object.entries(exp.providers)[0] as [
      string,
      Experience["providers"][string],
    ];
    const missing = `sha256:${"0".repeat(56)}${Date.now().toString(16).padStart(8, "0").slice(-8)}`;
    const put = await putExperience(experienceBlobs, {
      ...exp,
      versionHash: "",
      parents: [],
      providers: {
        ...exp.providers,
        [handle]: { ...spec, reshaping: { engine: "QuickJS", scriptRef: missing } },
      },
    });
    if (!put.ok) throw new Error(put.finding.message);
    const hash = put.experience.versionHash;
    await pool.query(
      "INSERT INTO app.experience_versions (version_hash, dashboard_id, content_ref) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
      [hash, gen.dashboardId, put.ref.__loomContent]
    );
    await backfillExperienceRefs();
    const refs = (
      await pool.query<{ blob_address: string }>(
        "SELECT blob_address FROM app.experience_refs WHERE version_hash = $1",
        [hash]
      )
    ).rows.map((r) => r.blob_address);
    expect(refs).toContain(put.ref.__loomContent); // its own bytes are protected
    expect(refs).not.toContain(missing); // the missing script is skipped, not fatal
    expect(
      (
        await pool.query(
          "SELECT 1 FROM app.experience_versions WHERE version_hash = $1 AND refs_recorded_at IS NOT NULL",
          [hash]
        )
      ).rowCount
    ).toBe(1); // visited once: the next boot does not read it again
  });

  it("every version records its references: its own blob and each script it names", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "refs recorded",
      requestId: "dx-retention-refs",
    });
    const hash = (await headOf(gen.dashboardId)).versionHash as string;
    const { rows } = await pool.query<{ blob_address: string }>(
      "SELECT blob_address FROM app.experience_refs WHERE version_hash = $1",
      [hash]
    );
    const content = (
      await pool.query<{ content_ref: string }>(
        "SELECT content_ref FROM app.experience_versions WHERE version_hash = $1",
        [hash]
      )
    ).rows[0].content_ref;
    expect(rows.map((r) => r.blob_address).sort()).toEqual(
      [content, ...(await scriptRefsOf(hash))].sort()
    );
  });
});

// Final review M5: concurrent owner loads of one drifting head share ONE repair (single flight).
describe("repair single flight", () => {
  let dashboardId: string;
  beforeAll(async () => {
    dashboardId = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "single flight",
        requestId: "dx-single-flight",
      })
    ).dashboardId;
  }, 60_000);

  it("two concurrent owner loads of a drifting head pay the model ONCE; both are served the repair", async () => {
    // A provider whose QuickJS reshape throws: output drift, repaired by the model flow.
    const drift = async () => {
      const head0 = await headOf(dashboardId);
      const exp = await getVersion(head0.versionHash as string);
      const script = new TextEncoder().encode(
        `(() => { throw new Error("drift ${Date.now()} ${Math.random()}"); })()`
      );
      const scriptRef = (await new PgContentStore(pool).put(script)).__loomContent;
      const [handle, spec] = Object.entries(exp.providers)[0] as [
        string,
        Experience["providers"][string],
      ];
      const ckpt = await saveCheckpoint({
        dashboardId,
        kind: "visual",
        label: "drifting reshape",
        layout: head0.layout,
        manifest: head0.manifest,
        experience: {
          ...exp,
          versionHash: "",
          parents: [exp.versionHash],
          providers: {
            ...exp.providers,
            [handle]: { ...spec, reshaping: { engine: "QuickJS", scriptRef } },
          },
        },
        fields: head0.fields,
        parentCheckpointId: head0.id,
        expectedHeadId: head0.id,
      });
      return { handle, ckpt };
    };
    const runs = async (): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(DISTINCT execution_id) AS n FROM public.events WHERE execution_id LIKE 'rep-%'"
          )
        ).rows[0].n
      );
    const repairsOf = async (parent: string): Promise<number> =>
      (
        await pool.query(
          "SELECT id FROM app.checkpoints WHERE dashboard_id = $1 AND kind = 'repair' AND parent_checkpoint_id = $2",
          [dashboardId, parent]
        )
      ).rowCount ?? 0;

    // What ONE load of a drifting head spends.
    const solo = await drift();
    const soloBefore = await runs();
    await hydrate(dashboardId, (await headOf(dashboardId)).layout);
    const oneLoad = (await runs()) - soloBefore;
    expect(oneLoad).toBeGreaterThan(0);

    // Two concurrent loads spend exactly that — once — and both are served the repair.
    const pair = await drift();
    const before = await runs();
    const layout = (await headOf(dashboardId)).layout;
    const [a, b] = await Promise.all([hydrate(dashboardId, layout), hydrate(dashboardId, layout)]);
    expect((await runs()) - before).toBe(oneLoad);
    for (const res of [a, b])
      expect(res.results.find((r) => r.opaqueHandle === pair.handle)?.status).toBe("REPAIRED");
    expect(await repairsOf(pair.ckpt.id)).toBe(1);
    expect(await repairsOf(solo.ckpt.id)).toBe(1);
  });

  it("split per-widget loads: a follower whose handle the leader did not cover still gets its own repair", async () => {
    const head0 = await headOf(dashboardId);
    const exp = await getVersion(head0.versionHash as string);
    const entries = Object.entries(exp.providers).slice(0, 2) as [
      string,
      Experience["providers"][string],
    ][];
    const providers = { ...exp.providers };
    for (const [h, spec] of entries) {
      const bytes = new TextEncoder().encode(
        `(() => { throw new Error("drift ${h} ${Date.now()} ${Math.random()}"); })()`
      );
      const scriptRef = (await new PgContentStore(pool).put(bytes)).__loomContent;
      providers[h] = { ...spec, reshaping: { engine: "QuickJS", scriptRef } };
    }
    await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: "two drifting reshapes",
      layout: head0.layout,
      manifest: head0.manifest,
      experience: { ...exp, versionHash: "", parents: [exp.versionHash], providers },
      fields: head0.fields,
      parentCheckpointId: head0.id,
      expectedHeadId: head0.id,
    });
    const layout = (await headOf(dashboardId)).layout;
    const only = (handle: string) => ({
      ...layout,
      components: layout.components.filter((c) => c.opaqueHandle === handle),
    });
    const [h1, h2] = entries.map(([h]) => h);
    const [a, b] = await Promise.all([
      hydrate(dashboardId, only(h1 as string)),
      hydrate(dashboardId, only(h2 as string)),
    ]);
    expect(a.results.find((r) => r.opaqueHandle === h1)?.status).toBe("REPAIRED");
    expect(b.results.find((r) => r.opaqueHandle === h2)?.status).toBe("REPAIRED");
  });
});

describe("legacy rows (pre-flight P16): converted on their first write, never refused", () => {
  /** A row as a pre-6.1 server wrote it: legacy columns only, `version_hash` NULL. */
  async function legacyDashboard(
    label: string,
    layout: PublicLayoutSchema,
    manifest: PrivateExecutionManifest
  ): Promise<string> {
    const id = await createDashboard({ ownerId: "alice", title: "Legacy" });
    await saveCheckpoint({
      dashboardId: id,
      kind: "generate",
      label,
      layout: { ...layout, blueprintId: id },
      manifest,
      expectedHeadId: null,
    });
    return id;
  }

  it("hydrate serves a legacy head through the legacy path and never converts it", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a source for a legacy copy",
      requestId: "dx-legacy-src",
    });
    const src = await headOf(gen.dashboardId);
    const id = await legacyDashboard("legacy prompt", src.layout, src.manifest);
    const head = await headOf(id);
    expect(head.versionHash).toBeUndefined();
    // GET answers a legacy row exactly as before: the layout, and no wire.
    const detail = await alice.json<DashboardDetail>("GET", `/api/dashboards/${id}`);
    expect(detail.layout?.components.length).toBe(head.layout.components.length);
    for (const k of ["blueprint", "inventory", "dashboard"]) expect(detail).not.toHaveProperty(k);
    const res = await hydrate(id, head.layout);
    for (const r of res.results) expect(r.status, r.componentId).toBe("SUCCESS");
    expect(await versionHashOf(head.id)).toBeNull();

    // The first write converts the head (the migration's own conversion), then advances it.
    const target = head.layout.components.find((c) => c.opaqueHandle !== undefined);
    const patched = await alice("PATCH", `/api/dashboards/${id}/layout`, {
      ops: [{ op: "move", componentId: target?.id, x: 0, y: 40 }],
      label: "moved",
    });
    expect(patched.status).toBe(200);
    const converted = await versionHashOf(head.id);
    expect(converted).toMatch(/^sha256:/);
    expect((await getVersion(converted as string)).intent.objective).toBe("legacy prompt");
    const next = await headOf(id);
    expect(next.id).not.toBe(head.id);
    expect((await getVersion(next.versionHash as string)).parents).toEqual([converted]);
    expect(next.layout.components.find((c) => c.id === target?.id)?.position).toMatchObject({
      y: 40,
    });
  });

  it("a legacy generate row written since the privacy rulings converts with its REAL prompt (editor_label) as the intent", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a source for a neutral-label legacy copy",
      requestId: "dx-neutral-src",
    });
    const src = await headOf(gen.dashboardId);
    const id = await createDashboard({ ownerId: "alice", title: "Legacy neutral" });
    await saveCheckpoint({
      dashboardId: id,
      kind: "generate",
      label: "Generated dashboard",
      editorLabel: "the real prompt behind a neutral label",
      layout: { ...src.layout, blueprintId: id },
      manifest: src.manifest,
      expectedHeadId: null,
    });
    const head = await headOf(id);
    const target = head.layout.components.find((c) => c.opaqueHandle !== undefined);
    const patched = await alice("PATCH", `/api/dashboards/${id}/layout`, {
      ops: [{ op: "move", componentId: target?.id, x: 0, y: 40 }],
      label: "moved",
    });
    expect(patched.status).toBe(200);
    const converted = await versionHashOf(head.id);
    expect((await getVersion(converted as string)).intent.objective).toBe(
      "the real prompt behind a neutral label"
    );
  });

  it("a VIEWER's load of a legacy head with output drift runs no repair flow (no model spend); the owner's does", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a source for a drifting legacy copy",
      requestId: "dx-legacy-drift",
    });
    const src = await headOf(gen.dashboardId);
    // One node's reshape script now throws: output drift, which legacy repairs with the model.
    const target = src.manifest.nodes.find((n) => n.componentId !== "" && n.outputHandle !== "");
    const manifest = {
      nodes: src.manifest.nodes.map((n) =>
        n.id === target?.id
          ? { ...n, reshape: { script: "(() => { throw new Error('drifted'); })()" } }
          : n
      ),
    };
    const id = await legacyDashboard("drifting legacy", src.layout, manifest);
    const head = await headOf(id);
    const repairRuns = async (): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(DISTINCT execution_id) AS n FROM public.events WHERE execution_id LIKE 'rep-%'"
          )
        ).rows[0].n
      );
    const { token } = await alice.json<{ token: string }>("POST", `/api/dashboards/${id}/share`, {
      mode: "live",
      access: "review",
    });
    const before = await repairRuns();
    const viewer = (await (
      await fetch(`${serverUrl}/api/hydrate`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${await login(serverUrl, "bob")}`,
          "x-share-token": token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          batchId: "x-legacy-viewer",
          dashboardId: id,
          requests: requestsOf(head.layout),
        }),
      })
    ).json()) as HydrationResponse;
    expect(await repairRuns()).toBe(before); // zero repair-flow (model) runs for a viewer
    const drifted = viewer.results.find((r) => r.opaqueHandle === target?.outputHandle);
    expect(drifted?.status).toBe("ERROR"); // report-and-proceed: the widget waits for a repair
    expect((await headOf(id)).id).toBe(head.id);

    // The owner's load of the same head does run it (the counter is live) and repairs.
    const owned = await hydrate(id, head.layout);
    expect(await repairRuns()).toBeGreaterThan(before);
    expect(owned.results.find((r) => r.opaqueHandle === target?.outputHandle)?.status).toBe(
      "REPAIRED"
    );
  });

  it("a legacy head: a review token of it beside the id of a dashboard the caller owns is 403, with no repair run", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a source for a confused-deputy legacy copy",
      requestId: "dx-legacy-confused",
    });
    const src = await headOf(gen.dashboardId);
    const target = src.manifest.nodes.find((n) => n.outputHandle !== "");
    const manifest = {
      nodes: src.manifest.nodes.map((n) =>
        n.id === target?.id
          ? { ...n, reshape: { script: "(() => { throw new Error('drifted'); })()" } }
          : n
      ),
    };
    const id = await legacyDashboard("confused legacy", src.layout, manifest);
    const head = await headOf(id);
    const { token } = await alice.json<{ token: string }>("POST", `/api/dashboards/${id}/share`, {
      mode: "live",
      access: "review",
    });
    const bob = await login(serverUrl, "bob");
    const bobs = (
      await (
        await fetch(`${serverUrl}/api/generate`, {
          method: "POST",
          headers: { authorization: `Bearer ${bob}`, "content-type": "application/json" },
          body: JSON.stringify({ prompt: "bob's own legacy check", requestId: "dx-bob-legacy" }),
        })
      ).json()
    ).dashboardId as string;
    const runs = async (): Promise<number> =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(DISTINCT execution_id) AS n FROM public.events WHERE execution_id LIKE 'rep-%'"
          )
        ).rows[0].n
      );
    const before = await runs();
    const res = await fetch(`${serverUrl}/api/hydrate`, {
      method: "POST",
      headers: { authorization: `Bearer ${bob}`, "content-type": "application/json" },
      body: JSON.stringify({
        batchId: "x-legacy-confused",
        dashboardId: bobs,
        shareToken: token,
        requests: requestsOf(head.layout),
      }),
    });
    expect(res.status).toBe(403);
    expect(await runs()).toBe(before);
    expect((await headOf(id)).id).toBe(head.id);
  });

  it("a head the converter refuses keeps the legacy write path; a loom-ui Operation is 409 not-migrated", async () => {
    const id = await legacyDashboard(
      "unpinned",
      {
        blueprintId: "x",
        title: "Unpinned",
        components: [
          {
            id: "rev",
            type: "metric_card",
            title: "Revenue",
            position: { x: 0, y: 0, w: 4, h: 2 },
            priority: "P0",
            opaqueHandle: "OPQ_001",
            config: {},
          },
        ],
      },
      {
        nodes: [
          {
            id: "rev",
            componentId: "rev",
            componentType: "metric_card",
            outputHandle: "OPQ_001",
            tool: "sales.summary",
            params: { from: "$now-30d", to: "$now" },
            dependsOn: [],
            expectedSchemaHash: "",
            reshape: {},
            priority: "P0",
          },
        ],
      }
    );
    const head = await headOf(id);
    const legacy = await alice("PATCH", `/api/dashboards/${id}/layout`, {
      ops: [{ op: "move", componentId: "rev", x: 4, y: 0 }],
      label: "moved",
    });
    expect(legacy.status).toBe(200);
    const next = await headOf(id);
    expect(next.id).not.toBe(head.id);
    expect(await versionHashOf(head.id)).toBeNull();
    expect(await versionHashOf(next.id)).toBeNull();
    expect(next.layout.components[0]?.position).toMatchObject({ x: 4, y: 0 });

    const op = await alice("PATCH", `/api/dashboards/${id}/layout`, {
      ops: [{ type: "setPlacement", nodeId: "rev", row: 2, column: 1 }],
      label: "op",
    });
    expect(op.status).toBe(409);
    expect(((await op.json()) as { error: string }).error).toBe("not-migrated");
    expect((await headOf(id)).id).toBe(next.id);
  });

  it("a legacy row that kept a removed widget's node converts on its first write, and the node survives", async () => {
    const id = await legacyDashboard(
      "kept dependency",
      {
        blueprintId: "x",
        title: "Kept",
        components: [
          {
            id: "c",
            type: "metric_card",
            title: "C",
            position: { x: 0, y: 0, w: 4, h: 2 },
            priority: "P1",
            opaqueHandle: "OPQ_002",
            config: {},
          },
        ],
      },
      {
        nodes: [
          {
            id: "a",
            componentId: "a",
            componentType: "data_table",
            outputHandle: "OPQ_001",
            tool: "sales.top_products",
            params: {},
            dependsOn: [],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
          {
            id: "c",
            componentId: "c",
            componentType: "metric_card",
            outputHandle: "OPQ_002",
            tool: "sales.summary",
            params: { sku: "{{nodes.a.output.rows[0].sku}}" },
            dependsOn: ["a"],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
        ],
      }
    );
    const head = await headOf(id);
    const res = await alice("PATCH", `/api/dashboards/${id}/layout`, {
      ops: [{ op: "move", componentId: "c", x: 4, y: 0 }],
      label: "moved",
    });
    expect(res.status).toBe(200);
    expect(await versionHashOf(head.id)).toMatch(/^sha256:/);
    const next = await headOf(id);
    expect(next.versionHash).toMatch(/^sha256:/);
    expect(next.manifest.nodes.map((n) => n.id).sort()).toEqual(["a", "c"]);
    expect(next.layout.components.map((c) => c.id)).toEqual(["c"]);
  });

  it("a head whose Experience has no faithful legacy projection stays legacy, and legacy edits still apply", async () => {
    // Two widgets of different types on one handle: legacy's one manifest node reshapes for the
    // first only, so the Experience cannot be written back (shared-handle-type-mismatch).
    const id = await legacyDashboard(
      "shared handle",
      {
        blueprintId: "x",
        title: "Shared",
        components: [
          {
            id: "a",
            type: "data_table",
            title: "A",
            position: { x: 0, y: 0, w: 6, h: 3 },
            priority: "P1",
            opaqueHandle: "OPQ_001",
            config: {},
          },
          {
            id: "b",
            type: "metric_card",
            title: "B",
            position: { x: 6, y: 0, w: 3, h: 2 },
            priority: "P1",
            opaqueHandle: "OPQ_001",
            config: {},
          },
        ],
      },
      {
        nodes: [
          {
            id: "a",
            componentId: "a",
            componentType: "data_table",
            outputHandle: "OPQ_001",
            tool: "sales.top_products",
            params: {},
            dependsOn: [],
            expectedSchemaHash: "h",
            reshape: {},
            priority: "P1",
          },
        ],
      }
    );
    const head = await headOf(id);
    const res = await alice("PATCH", `/api/dashboards/${id}/layout`, {
      ops: [{ op: "move", componentId: "b", x: 6, y: 3 }],
      label: "moved",
    });
    expect(res.status).toBe(200);
    expect(await versionHashOf(head.id)).toBeNull();
    const next = await headOf(id);
    expect(await versionHashOf(next.id)).toBeNull();
    expect(next.layout.components.find((c) => c.id === "b")?.position).toMatchObject({ y: 3 });
    expect((await getDashboard(id))?.currentCheckpointId).toBe(next.id);
    expect(await getCheckpoint(head.id)).toBeDefined();
  });

  it("restoring a legacy historical checkpoint converts it for the copy only: the source row stays legacy", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a source to restore",
      requestId: "dx-restore-src",
    });
    const src = await headOf(gen.dashboardId);
    const id = await legacyDashboard("restore me", src.layout, src.manifest);
    const first = await headOf(id);
    // A second legacy row moves the head, so the first is history.
    await saveCheckpoint({
      dashboardId: id,
      kind: "visual",
      label: "later",
      layout: first.layout,
      manifest: first.manifest,
      parentCheckpointId: first.id,
      expectedHeadId: first.id,
    });
    const res = await alice("POST", `/api/dashboards/${id}/checkpoints/${first.id}/restore`);
    expect(res.status).toBe(200);
    expect(await versionHashOf(first.id)).toBeNull();
    const restored = await headOf(id);
    expect(restored.kind).toBe("restore");
    expect(restored.versionHash).toMatch(/^sha256:/);
  });

  it("forking a legacy checkpoint converts it for the COPY only: the source row stays legacy", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a source to fork",
      requestId: "dx-fork-src",
    });
    const src = await headOf(gen.dashboardId);
    const id = await legacyDashboard("fork me", src.layout, src.manifest);
    const head = await headOf(id);
    const { dashboardId: forked } = await alice.json<{ dashboardId: string }>(
      "POST",
      `/api/dashboards/${id}/checkpoints/${head.id}/fork`
    );
    expect(await versionHashOf(head.id)).toBeNull();
    const fh = await headOf(forked);
    expect(fh.versionHash).toMatch(/^sha256:/);
    const exp = await getVersion(fh.versionHash as string);
    expect(exp.experienceId).toBe(forked);
    expect(exp.parents).toEqual([]);
    const res = await hydrate(forked, fh.layout);
    for (const r of res.results) expect(r.status, r.componentId).toBe("SUCCESS");
  });
});
