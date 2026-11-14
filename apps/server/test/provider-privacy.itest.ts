import type {
  AuthoringView,
  CheckpointDetail,
  ExperimentSummary,
  GenerateResponse,
  PublishResponse,
  ShareResponse,
} from "@genui/shared";
import type { Experience } from "@loomwork/ui-core";
import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appendChatMessage } from "../app/chat/surface";
import { experienceOf } from "../app/services/experience";
import { PgContentStore } from "../app/store/content";
import { getHead, saveCheckpoint } from "../app/store/dashboards";
import { experienceBlobs, getVersion } from "../app/store/experiences";
import { addNotification } from "../app/store/notifications";
import { audienceOf } from "../app/store/shareVisits";
import { migrateLoomDb } from "./db";
import { headView } from "./headView";
import { type ApiClient, MCP_APPS_TOKEN, apiClient, login, startTestServer } from "./server";

// Spec §3.3 + user ruling P8: providers — tool names, arguments, scripts, schema pins — never
// reach a VIEWER-FACING response. Each response below is scanned for the spec's field names AND
// for provider CONTENT: the offline tools' ids, the Named reshaper keys, a reshape script's source,
// the reserved `__user` argument, the generate prompt, and — read back from the owner's own
// developer view — every schema pin, reshape script body and distinctive argument value this
// dashboard's providers actually carry. The developer view (`/authoring`, and its remap) is the
// explicit exemption: the OWNER and its EDITORS (genUI's `canEdit` — owner, or a live edit share)
// see it; a viewer (a review share, any snapshot share) or a stranger gets 403 and no provider
// bytes; no session is 401; the public plane has no route to it.
// Not covered here, by ruling (see app/services/viewerText.ts): tool-CATALOGUE notifications
// (tool_discovered/changed/removed) name tools every signed-in account can already list (GET
// /api/authoring/tools) — the catalogue, not a dashboard's providers; the notifications test pins
// that exemption and scans the rest of the feed; and an analyst answer is model prose over the viewer's own question, which no redaction can cover.

/** Distinctive, so its absence from every response means something. */
const PROMPT = "sales & inventory overview for the privacy walrus audit";

const FIELD_NAMES = [
  /"executionGraph"/,
  /"toolName"/,
  /"scriptRef"/,
  /"toolSchemaHash"/,
  /"expectedSchemaHash"/,
  /"reshapeScript"/,
  /"arguments"/,
];
const CONTENT = [
  /\bsales\.(summary|revenue_timeseries|revenue_by_region|top_products)\b/,
  /\binventory\.(levels|timeseries)\b/,
  /\b(products|regions)\.list\b/,
  /\|(timeseries_chart|bar_chart|metric_card|data_table|status_card)\b/,
  /input\.items/, // the offline stock_status reshape script's source
  /__user/,
];
const FORBIDDEN = [...FIELD_NAMES, ...CONTENT];
/**
 * The generate prompt is the Experience's intent, inside its content hash: a compiled Blueprint
 * is titled with the dashboard's own title instead (D3), so no WIRE-bearing response carries it.
 * (The history drawer's checkpoint label and the chat transcript show the owner's prompt by
 * product design — they are not provider bytes, and are scanned for everything else.)
 */
const PROMPT_TEXT = /privacy walrus audit|walrusrefine|walrusedit|walrusecho|walrusreply/;
/** The owner's refine instructions (an LLM refine and a deterministic edit): editor-only too. */
// The quoted phrase is echoed by the (offline) model's reply, as a real model would quote it: the
// reply to an authoring turn is editor-only too.
const REFINE_INSTRUCTION = 'focus on the EMEA region walrusrefine, "walrusecho"';
const EDIT_INSTRUCTION = "hide that column walrusedit";
/** Provider content read from the owner's developer view (filled in `beforeAll`). */
const providerStrings = new Set<string>();

function assertPrivate(label: string, text: string, opts: { promptAllowed?: boolean } = {}): void {
  for (const re of FORBIDDEN) expect(text, `${label} leaks ${re}`).not.toMatch(re);
  if (opts.promptAllowed !== true)
    expect(text, `${label} leaks the generate prompt`).not.toMatch(PROMPT_TEXT);
  for (const s of providerStrings) expect(text, `${label} leaks ${s}`).not.toContain(s);
}

/** Every string leaf of an argument object, recursively. */
function stringLeaves(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringLeaves(v, out);
  else if (value !== null && typeof value === "object")
    for (const v of Object.values(value)) stringLeaves(v, out);
  return out;
}

let baseUrl: string;
let mcpAppsUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let bob: ApiClient;
let dashboardId: string;
let genCheckpoint: string;
let editCheckpoint: string;
/** The dashboard's real handles, so every hydrate below actually runs its providers. */
let requests: { componentId: string; opaqueHandle: string; priority: string }[] = [];
const hydrateBody = (extra: Record<string, unknown> = {}) => ({
  dashboardId,
  batchId: "privacy",
  requests,
  ...extra,
});

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  mcpAppsUrl = server.mcpAppsUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  bob = apiClient(baseUrl, await login(baseUrl, "bob"));
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: PROMPT,
    requestId: "privacy-gen",
  });
  dashboardId = gen.dashboardId;
  requests = (await headView(dashboardId)).requests;
  expect(requests.length).toBeGreaterThan(2);

  // The providers this dashboard really has, from the one view allowed to name them.
  const view = await alice.json<AuthoringView>("GET", `/api/dashboards/${dashboardId}/authoring`);
  for (const c of view.components) {
    if (c.expectedSchemaHash !== "") providerStrings.add(c.expectedSchemaHash);
    // A script body as it would appear JSON-encoded in a response.
    if (c.reshapeScript !== "") providerStrings.add(JSON.stringify(c.reshapeScript).slice(1, -1));
    // Argument values distinctive enough to mean a leak (short/common tokens — "30d", a region
    // code a filter chip also shows — are not provider bytes by themselves).
    for (const v of stringLeaves(c.params)) if (v.length >= 12) providerStrings.add(v);
  }
  expect(view.components.some((c) => c.expectedSchemaHash !== "")).toBe(true); // not vacuous

  assertPrivate("POST /api/generate", JSON.stringify(gen));
  const listed = await alice.json<{ checkpoints: CheckpointDetail[] }>(
    "GET",
    `/api/dashboards/${dashboardId}/checkpoints`
  );
  genCheckpoint = (listed.checkpoints.find((c) => c.kind === "generate") as CheckpointDetail).id;
  const moved = await alice.json<{ checkpointId: string }>(
    "PATCH",
    `/api/dashboards/${dashboardId}/layout`,
    {
      ops: [{ type: "setPlacement", nodeId: "revenue_summary", row: 13, column: 1 }],
      label: "move",
    }
  );
  editCheckpoint = moved.checkpointId;
}, 60_000);

afterAll(async () => {
  await close?.();
});

describe("provider privacy over every viewer-facing response (spec §3.3)", () => {
  it("dashboard GET (head and a checkpoint preview), the checkpoint list, and the owner's hydrate", async () => {
    const head = await alice("GET", `/api/dashboards/${dashboardId}`);
    const text = await head.text();
    expect(text).toContain('"blueprint"');
    assertPrivate("GET /api/dashboards/:id", text);
    const preview = await (
      await alice("GET", `/api/dashboards/${dashboardId}?checkpointId=${genCheckpoint}`)
    ).text();
    expect(preview).toContain('"blueprint"');
    assertPrivate("GET ?checkpointId=", preview);
    const listed = await (await alice("GET", `/api/dashboards/${dashboardId}/checkpoints`)).text();
    expect(listed).toContain('"versionHash"'); // previews GET `?checkpointId=` by it
    assertPrivate("GET /checkpoints", listed, { promptAllowed: true });
    const hydrated = await (await alice("POST", "/api/hydrate", hydrateBody())).text();
    expect(hydrated).toContain('"SUCCESS"'); // providers really ran (and failed nowhere visible)
    assertPrivate("POST /api/hydrate", hydrated);
  });

  it("a live share, a snapshot share, and the shared hydrate", async () => {
    for (const mode of ["live", "snapshot"] as const) {
      const share = await alice.json<ShareResponse>(
        "POST",
        `/api/dashboards/${dashboardId}/share`,
        { mode }
      );
      // As a recipient (bob) — a snapshot of alice's all-region data is a 403 for him (region
      // RBAC), a body scanned too — and as the sharer, whose snapshot body carries the frozen data.
      const asBob = await fetch(`${baseUrl}/api/shared/${share.token}`, {
        headers: { authorization: `Bearer ${await login(baseUrl, "bob")}` },
      });
      assertPrivate(`GET /api/shared (${mode}, recipient)`, await asBob.text());
      const shared = await (await alice("GET", `/api/shared/${share.token}`)).text();
      expect(shared, mode).toContain('"blueprint"');
      assertPrivate(`GET /api/shared (${mode})`, shared);
      const res = await fetch(`${baseUrl}/api/hydrate`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-share-token": share.token,
          authorization: `Bearer ${await login(baseUrl, "bob")}`,
        },
        body: JSON.stringify(hydrateBody({ shareToken: share.token })),
      });
      const body = await res.text();
      // Bob's regions (EMEA) do not cover alice's all-region snapshot: its token grants him
      // nothing (403), exactly as /api/shared refuses him. (A covered snapshot never hydrates
      // live either — its data is frozen in the share.)
      expect(res.status, `${mode}: ${body}`).toBe(mode === "live" ? 200 : 403);
      assertPrivate(`POST /api/hydrate (${mode} share)`, body);
    }
  });

  it("a published page and its hydrate (no auth)", async () => {
    const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${dashboardId}/publish`);
    const token = pub.publicToken as string;
    const page = await (await fetch(`${baseUrl}/api/public/pages/${token}`)).text();
    expect(page).toContain('"blueprint"');
    assertPrivate("GET /api/public/pages/:token", page);
    const res = await fetch(`${baseUrl}/api/public/pages/${token}/hydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests: hydrateBody().requests }),
    });
    expect(res.status).toBe(200);
    assertPrivate("POST /api/public/pages/:token/hydrate", await res.text());
  });

  it("an experiment serve", async () => {
    const exp = await alice.json<ExperimentSummary>(
      "POST",
      `/api/dashboards/${dashboardId}/experiments`,
      {
        name: "privacy",
        goal: "click",
        split: 0.5,
        variantACheckpointId: genCheckpoint,
        variantBCheckpointId: editCheckpoint,
      }
    );
    const served = await (await alice("GET", `/api/experiments/${exp.id}/serve`)).text();
    expect(served).toContain('"blueprint"');
    assertPrivate("GET /api/experiments/:id/serve", served);
  });
});

describe("the owner-and-editor authoring exemption (user ruling P8)", () => {
  const authoringAs = async (token: string | undefined, shareToken?: string): Promise<Response> =>
    fetch(`${baseUrl}/api/dashboards/${dashboardId}/authoring`, {
      headers: {
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
        ...(shareToken !== undefined && { "x-share-token": shareToken }),
      },
    });

  it("serves the owner's developer view — a response allowed to name providers", async () => {
    const res = await alice("GET", `/api/dashboards/${dashboardId}/authoring`);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/\bsales\.summary\b/); // the exemption is real, not vacuous
  });

  it("serves an EDITOR (a live edit share) the same view", async () => {
    const share = await alice.json<ShareResponse>("POST", `/api/dashboards/${dashboardId}/share`, {
      mode: "live",
      access: "edit",
    });
    const res = await authoringAs(await login(baseUrl, "bob"), share.token);
    expect(res.status).toBe(200);
    expect(await res.text()).toMatch(/\bsales\.summary\b/);
  });

  it("refuses a VIEWER — a review share and a snapshot share — with 403 and zero provider bytes", async () => {
    const bobToken = await login(baseUrl, "bob");
    for (const req of [{ mode: "live", access: "review" }, { mode: "snapshot" }] as const) {
      const share = await alice.json<ShareResponse>(
        "POST",
        `/api/dashboards/${dashboardId}/share`,
        req
      );
      expect(share.access).toBe("review");
      const res = await authoringAs(bobToken, share.token);
      expect(res.status, JSON.stringify(req)).toBe(403);
      assertPrivate(`GET /authoring (viewer, ${req.mode})`, await res.text());
    }
  });

  it("refuses a stranger (403), no session (401) and the public plane (401, no route), all with zero provider bytes", async () => {
    const stranger = await bob("GET", `/api/dashboards/${dashboardId}/authoring`);
    expect(stranger.status).toBe(403);
    assertPrivate("GET /authoring (no access)", await stranger.text());
    const anonymous = await authoringAs(undefined);
    expect(anonymous.status).toBe(401);
    assertPrivate("GET /authoring (no session)", await anonymous.text());
    const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${dashboardId}/publish`);
    const onPublic = await fetch(
      `${baseUrl}/api/public/pages/${pub.publicToken as string}/authoring`
    );
    expect(onPublic.status).toBe(401); // the public plane matches no authoring route; it falls to the user gate
    assertPrivate("GET /api/public/pages/:token/authoring", await onPublic.text());
  });
});

// ── Fix round 1: EVERY route a viewer can reach, read AS a viewer ────────────────────────────
// Bob holds a REVIEW share. Before he reads anything, the dashboard gains the labels a viewer
// must never see the detail of: a remap (a tool was named) and a drift repair (tools were named),
// beside the generate prompt. User rulings: labels / chat / SSE / notifications carry no tool
// names, the generate prompt only for the owner and editors; a fork needs edit rights; remap is
// the developer view's sibling exemption (edit rights).

/** A viewer's live stream: every SSE frame bob receives while the scenario runs. */
function openStream(token: string): { text: () => string; close: () => void } {
  const ctrl = new AbortController();
  let buf = "";
  void (async () => {
    try {
      const res = await fetch(`${baseUrl}/api/events?token=${token}`, { signal: ctrl.signal });
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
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
  return { text: () => buf, close: () => ctrl.abort() };
}

const until = async (cond: () => boolean, ms = 10_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
};

describe("every viewer-reachable route, as a viewer (fix round 1)", () => {
  let bobToken: string;
  let review: string;
  let stream: { text: () => string; close: () => void };
  let strangerDash: string;
  let refusedDash: string;
  let pool: Pool;

  const asBob = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${bobToken}`,
        "x-share-token": review,
        "content-type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });

  beforeAll(async () => {
    bobToken = await login(baseUrl, "bob");
    pool = await migrateLoomDb();
    experienceBlobs.attach(new PgContentStore(pool));
    // Bob's stream opens BEFORE he holds any share: a dashboard he cannot see never reaches it.
    stream = openStream(bobToken);
    await until(() => stream.text().includes('"hello"'));
    const other = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a dashboard bob was never shown",
      requestId: "privacy-stranger",
    });
    strangerDash = other.dashboardId;

    // A snapshot of alice's all-region data, which Bob (EMEA) may not open: its token must not
    // seat him in that dashboard's live audience either.
    const snapDash = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a snapshot bob's regions do not cover",
      requestId: "privacy-refused",
    });
    refusedDash = snapDash.dashboardId;
    const snap = (
      await alice.json<ShareResponse>("POST", `/api/dashboards/${refusedDash}/share`, {
        mode: "snapshot",
      })
    ).token;
    const refusedHeaders = { authorization: `Bearer ${bobToken}`, "x-share-token": snap };
    expect((await fetch(`${baseUrl}/api/shared/${snap}`, { headers: refusedHeaders })).status).toBe(
      403
    );
    expect(
      (await fetch(`${baseUrl}/api/dashboards/${refusedDash}`, { headers: refusedHeaders })).status
    ).toBe(403);
    await alice.json("PATCH", `/api/dashboards/${refusedDash}/layout`, {
      ops: [{ type: "setPlacement", nodeId: "revenue_summary", row: 31, column: 1 }],
      label: "move",
    });

    // Bob co-authored this dashboard earlier (an edit link, above), and a user's MOST privileged
    // live link sets his reading — so revoke every edit link first: from here on he is a viewer.
    const { shares } = await alice.json<{ shares: { token: string; access: string }[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/shares`
    );
    for (const x of shares.filter((y) => y.access === "edit"))
      expect(
        (await alice("DELETE", `/api/dashboards/${dashboardId}/shares/${x.token}`)).status
      ).toBe(200);
    review = (
      await alice.json<ShareResponse>("POST", `/api/dashboards/${dashboardId}/share`, {
        mode: "live",
        access: "review",
      })
    ).token;
    expect((await asBob("GET", `/api/dashboards/${dashboardId}`)).status).toBe(200);

    // A remap: the owner repoints a widget (the label used to name the tool).
    const view = await alice.json<AuthoringView>("GET", `/api/dashboards/${dashboardId}/authoring`);
    const target = view.components.find(
      (c) => c.tool === "sales.summary"
    ) as AuthoringView["components"][number];
    const remap = await alice(
      "POST",
      `/api/dashboards/${dashboardId}/components/${target.componentId}/remap`,
      {
        tool: target.tool,
        params: Object.fromEntries(Object.entries(target.params).filter(([k]) => k !== "__user")),
      }
    );
    expect(remap.status, await remap.clone().text()).toBe(200);

    // A drift repair: stale one provider's pin, as a backend deploy would; the owner's load repairs.
    const head = (await getHead(dashboardId)) as NonNullable<Awaited<ReturnType<typeof getHead>>>;
    const exp = await getVersion(head.versionHash as string);
    const [handle, spec] = Object.entries(exp.providers)[0] as [
      string,
      Experience["providers"][string],
    ];
    const graph = spec.executionGraph.map((s, i, all) =>
      i === all.length - 1 ? { ...s, toolSchemaHash: "sha256:stale-pin" } : s
    );
    await saveCheckpoint({
      dashboardId,
      kind: "visual",
      label: "stale pin",
      experience: {
        ...exp,
        versionHash: "",
        parents: [exp.versionHash],
        providers: { ...exp.providers, [handle]: { ...spec, executionGraph: graph } },
      },
      fields: head.fields as NonNullable<typeof head.fields>,
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
    const repaired = await alice.json<{ results: { status: string }[] }>(
      "POST",
      "/api/hydrate",
      hydrateBody({ batchId: "privacy-repair" })
    );
    expect(repaired.results.some((r) => r.status === "REPAIRED")).toBe(true);

    // An analyst question and its answer, asked BY the viewer (canView).
    const ask = (await (
      await asBob("POST", `/api/dashboards/${dashboardId}/ask`, {
        question: "why did revenue dip?",
      })
    ).json()) as { executionId: string };
    const respond = await asBob("POST", `/api/dashboards/${dashboardId}/respond`, {
      executionId: ask.executionId,
      values: { timeframe: "last 30 days", focus: "EMEA" },
    });
    expect(respond.status).toBe(200);
    (globalThis as { __respondText?: string }).__respondText = await respond.text();
    expect((globalThis as { __respondText?: string }).__respondText).toContain('"answered"');
    // The owner refines — an LLM refine and a deterministic sub-widget edit, each with a marker
    // instruction that must reach Bob nowhere (label, chat, SSE).
    const refined = await alice("POST", `/api/dashboards/${dashboardId}/refine`, {
      prompt: REFINE_INSTRUCTION,
      requestId: "privacy-refine",
    });
    expect(refined.status, await refined.clone().text()).toBe(200);
    const edited = await alice("POST", `/api/dashboards/${dashboardId}/edit`, {
      instruction: EDIT_INSTRUCTION,
      op: { op: "configure", componentId: "revenue_summary", config: { hiddenColumns: ["x"] } },
      summary: "Hid a column walrusreply",
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    // Rows written before the ruling, which named tools: a remap label (off the mainline), a repair
    // note in the chat, and the owner's repair notification. Redacted on the way out.
    const headNow = (await getHead(dashboardId)) as NonNullable<
      Awaited<ReturnType<typeof getHead>>
    >;
    const headExp = (await experienceOf(headNow)) as NonNullable<
      Awaited<ReturnType<typeof experienceOf>>
    >;
    await saveCheckpoint({
      dashboardId,
      kind: "remap",
      label: 'Repointed "Revenue" to sales.revenue_timeseries',
      experience: { ...headExp.experience, versionHash: "", parents: [headExp.versionHash] },
      fields: headExp.fields,
      advanceHead: false,
    });
    await appendChatMessage(dashboardId, {
      author: "system",
      kind: "drift_repaired",
      text: "🔧 A backend data source changed shape — I repaired the mapping automatically (sales.summary).",
    });
    await addNotification({
      userId: "alice",
      type: "drift_repaired",
      payload: { dashboardId, tools: ["sales.summary"], checkpointId: headNow.id },
    });
    // A comment (review can comment).
    expect(
      (await asBob("POST", `/api/dashboards/${dashboardId}/comments`, { body: "looks right" }))
        .status
    ).toBe(200);

    // Wait for the frames the scan is about — not a fixed sleep: the viewer's readings of the
    // refine, of its reply and of the repair.
    await until(() =>
      ["Refined dashboard", "Updated the dashboard", "Auto-repaired a data mapping"].every((s) =>
        stream.text().includes(s)
      )
    );
    stream.close();
  }, 120_000);

  afterAll(async () => {
    stream?.close();
    await pool?.end();
  });

  it("the SSE stream: this dashboard's frames reach the viewer, neutral; another dashboard's never", () => {
    const frames = stream.text();
    expect(frames).toContain(`"dashboardId":"${dashboardId}"`); // not vacuous
    expect(frames).toContain('"checkpoint_created"');
    expect(frames).not.toContain(strangerDash);
    // A snapshot recipient refused by region RBAC never joins that dashboard's live audience.
    expect(frames).not.toContain(refusedDash);
    for (const s of ["Refined dashboard", "Updated the dashboard", "Auto-repaired a data mapping"])
      expect(frames, s).toContain(s);
    assertPrivate("SSE /api/events (viewer)", frames);
  });

  it("history and chat: neutral labels for the viewer, the prompt only for the owner, no tool names for anyone", async () => {
    const viewerList = await (
      await asBob("GET", `/api/dashboards/${dashboardId}/checkpoints`)
    ).text();
    assertPrivate("GET /checkpoints (viewer)", viewerList);
    for (const label of [
      "Generated dashboard",
      "Refined dashboard",
      "Repointed a widget's data source",
      "Auto-repaired a data mapping",
    ])
      expect(viewerList, label).toContain(label);
    const ownerList = await (
      await alice("GET", `/api/dashboards/${dashboardId}/checkpoints`)
    ).text();
    // The owner keeps the prompt and both instructions…
    for (const own of [/privacy walrus audit/, /walrusrefine/, /Hid a column/])
      expect(ownerList).toMatch(own);
    assertPrivate("GET /checkpoints (owner)", ownerList, { promptAllowed: true }); // …and no tool names

    const viewerChat = await (await asBob("GET", `/api/dashboards/${dashboardId}/chat`)).text();
    expect(viewerChat).toContain("Generated dashboard");
    expect(viewerChat).toContain("Refined dashboard");
    expect(viewerChat).toContain("Updated the dashboard");
    expect(viewerChat).not.toContain("editorText");
    assertPrivate("GET /chat (viewer)", viewerChat);
    const ownerChat = await (await alice("GET", `/api/dashboards/${dashboardId}/chat`)).text();
    // …the refine reply that quotes it, and the edit's reply.
    for (const own of [
      /privacy walrus audit/,
      /walrusrefine/,
      /walrusedit/,
      /Done as requested: \\"walrusecho\\"/,
      /Hid a column walrusreply/,
    ])
      expect(ownerChat).toMatch(own);
    assertPrivate("GET /chat (owner)", ownerChat, { promptAllowed: true });
  });

  it("the rest of the dashboard's viewer routes", async () => {
    const reads = [
      `/api/dashboards/${dashboardId}`,
      `/api/dashboards/${dashboardId}/agent-surface`,
      `/api/dashboards/${dashboardId}/comments`,
      `/api/dashboards/${dashboardId}/experiments`,
      `/api/a2ui/dashboards/${dashboardId}`,
    ];
    for (const path of reads) {
      const res = await asBob("GET", path);
      expect(res.status, path).toBe(200);
      assertPrivate(`GET ${path} (viewer)`, await res.text());
    }
    const { experiments } = (await (
      await asBob("GET", `/api/dashboards/${dashboardId}/experiments`)
    ).json()) as { experiments: ExperimentSummary[] };
    expect(experiments.length).toBeGreaterThan(0);
    const results = await asBob("GET", `/api/experiments/${experiments[0].id}/results`);
    expect(results.status).toBe(200);
    assertPrivate("GET /api/experiments/:id/results (viewer)", await results.text());
    assertPrivate(
      "POST /respond (viewer)",
      (globalThis as { __respondText?: string }).__respondText ?? ""
    );
    const action = await asBob("POST", `/api/a2ui/dashboards/${dashboardId}/action`, {
      version: "v1.0",
      action: {
        name: "refresh",
        surfaceId: `dashboard-${dashboardId}`,
        sourceComponentId: "x",
        context: {},
      },
    });
    assertPrivate("POST /api/a2ui/dashboards/:id/action (viewer)", await action.text());
    // The tool-CATALOGUE notices (tool_discovered/changed/removed) are the documented exemption:
    // they are broadcast and name tools every signed-in account can already list. Pin it: seed one
    // here (the shared dev DB may also hold real ones from a live tool-watch), and expect a viewer
    // request to carry it while still carrying no DASHBOARD provider detail in anything else.
    const CATALOGUE_TOOL = "catalogue.exemption_probe";
    await addNotification({ type: "tool_discovered", payload: { tool: CATALOGUE_TOOL } });
    const notes = await (await asBob("GET", "/api/notifications")).text();
    const viewerFeed = (JSON.parse(notes) as { notifications: { type: string }[] }).notifications;
    expect(notes).toContain(CATALOGUE_TOOL); // the exemption, intended: not a leak, not accidental
    assertPrivate(
      "GET /api/notifications (viewer, catalogue notices excluded)",
      JSON.stringify(viewerFeed.filter((n) => !n.type.startsWith("tool_")))
    );
    const ownerNotes = await (await alice("GET", "/api/notifications")).text();
    expect(ownerNotes).toContain('"drift_repaired"'); // not vacuous
    const ownerFeed = (JSON.parse(ownerNotes) as { notifications: { type: string }[] })
      .notifications;
    assertPrivate(
      "GET /api/notifications (owner, catalogue notices excluded)",
      JSON.stringify(ownerFeed.filter((n) => !n.type.startsWith("tool_")))
    );
  });

  // Slice 6.2 (R1): these egresses used to project the stored layout; they now project the
  // compiled Blueprint a viewer is served. Each is scanned for every provider byte — and shown
  // non-vacuous (it carries the dashboard's widgets and its data).
  it("the A2UI surface (owner and viewer), as projected from the compiled Blueprint", async () => {
    for (const [who, get] of [
      ["owner", () => alice("GET", `/api/a2ui/dashboards/${dashboardId}`)],
      ["viewer", () => asBob("GET", `/api/a2ui/dashboards/${dashboardId}`)],
    ] as const) {
      const res = await get();
      expect(res.status, who).toBe(200);
      const text = await res.text();
      const message = JSON.parse(text) as {
        createSurface: { components: { id: string }[]; dataModel: Record<string, unknown> };
      };
      expect(message.createSurface.components.length, who).toBeGreaterThan(2);
      expect(Object.keys(message.createSurface.dataModel).length, who).toBeGreaterThan(0);
      assertPrivate(`GET /api/a2ui/dashboards/:id (${who})`, text);
    }
  });

  it("the MCP App payload and its refresh (the published page's Blueprint), under the publisher", async () => {
    const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${dashboardId}/publish`);
    const token = pub.publicToken as string;
    for (const path of ["", "/app"]) {
      const tool = path === "" ? "genui_open_dashboard" : "genui_dashboard_data";
      const res = await fetch(`${mcpAppsUrl}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${MCP_APPS_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: tool, arguments: { token } },
        }),
      });
      expect(res.status, tool).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text) as {
        result: { structuredContent: { widgets: unknown[] }; isError?: boolean };
      };
      expect(body.result.isError, tool).toBeUndefined();
      expect(body.result.structuredContent.widgets.length, tool).toBeGreaterThan(2);
      assertPrivate(`MCP ${tool}`, text);
    }
  });

  it("codegen output (html, react, changelist) carries handles and data, never a provider; a viewer is refused", async () => {
    for (const target of ["html", "react"] as const) {
      const res = await alice("POST", `/api/dashboards/${dashboardId}/codegen`, { target });
      expect(res.status, target).toBe(200);
      const text = await res.text();
      const out = JSON.parse(text) as { files: { contents: string }[] };
      expect(out.files.length, target).toBeGreaterThan(0);
      expect(out.files.map((f) => f.contents).join("\n"), target).toMatch(/OPQ_|data-handle/);
      assertPrivate(`POST /codegen (${target})`, text);
    }
    const changelist = await alice("POST", `/api/dashboards/${dashboardId}/changelists`, {
      target: "react",
      team: "web-platform",
    });
    expect(changelist.status).toBe(200);
    assertPrivate("POST /changelists", await changelist.text());
    for (const path of ["codegen", "changelists"]) {
      const refused = await asBob("POST", `/api/dashboards/${dashboardId}/${path}`, {
        target: "html",
      });
      expect(refused.status, path).toBe(403);
      assertPrivate(`POST /${path} (viewer, refused)`, await refused.text());
    }
  });

  it("a fork needs edit rights: a review share, a snapshot share and a stranger get 403 with no provider bytes", async () => {
    const snapshot = (
      await alice.json<ShareResponse>("POST", `/api/dashboards/${dashboardId}/share`, {
        mode: "snapshot",
      })
    ).token;
    const refused = [
      await asBob("POST", `/api/dashboards/${dashboardId}/checkpoints/${genCheckpoint}/fork`),
      await asBob("POST", `/api/shared/${review}/fork`),
      await bob("POST", `/api/shared/${snapshot}/fork`),
      await bob("POST", `/api/dashboards/${dashboardId}/checkpoints/${genCheckpoint}/fork`),
    ];
    for (const res of refused) {
      expect(res.status).toBe(403);
      assertPrivate("POST fork (viewer)", await res.text());
    }
    const edit = (
      await alice.json<ShareResponse>("POST", `/api/dashboards/${dashboardId}/share`, {
        mode: "live",
        access: "edit",
      })
    ).token;
    expect((await bob("POST", `/api/shared/${edit}/fork`)).status).toBe(200);
  });

  it("remap is the developer view's sibling exemption: a viewer gets 403 and no provider bytes", async () => {
    const res = await asBob(
      "POST",
      `/api/dashboards/${dashboardId}/components/revenue_summary/remap`,
      {
        tool: "sales.summary",
        params: {},
      }
    );
    expect(res.status).toBe(403);
    assertPrivate("POST /remap (viewer)", await res.text());
  });

  it("the public plane: an application's nav and an authoring blueprint's public page", async () => {
    const slug = `privacy-${Date.now()}`;
    const app = await alice.json<{ id: string }>("POST", "/api/applications", {
      name: "Privacy",
      slug,
    });
    await alice.json("PATCH", `/api/dashboards/${dashboardId}/application`, {
      applicationId: app.id,
    });
    await alice.json("POST", `/api/applications/${app.id}/nav`, {
      nav: [{ dashboardId, label: "Overview" }],
    });
    await alice.json("POST", `/api/dashboards/${dashboardId}/publish`);
    const nav = await fetch(`${baseUrl}/api/public/apps/${slug}/nav`);
    expect(nav.status).toBe(200);
    const navText = await nav.text();
    expect(navText).toContain('"token"');
    assertPrivate("GET /api/public/apps/:slug/nav", navText);

    // An authoring blueprint bound to a real tool, approved, promoted and published. (Slice 6.2 /
    // A4b: the blueprint is a sealed Experience; ops are loom-ui operations.)
    const bp = await alice.json<{ lineage: { id: string } }>("POST", "/api/authoring/blueprints", {
      title: "Privacy page",
    });
    const id = bp.lineage.id;
    await alice.json("POST", `/api/authoring/blueprints/${id}/op`, {
      op: {
        type: "insertNode",
        parentId: "root",
        node: {
          id: "w1",
          order: "a0",
          kind: "semantic",
          span: 12,
          type: "metric_card",
          typeVersion: "1.0.0",
          label: { key: "Revenue", fallback: "Revenue" },
          props: {},
        },
      },
    });
    await alice.json("POST", `/api/authoring/blueprints/${id}/bind-tool`, {
      nodeId: "w1",
      toolName: "sales.summary",
    });
    // The OWNER's developer view is the explicit exemption: it carries the provider (non-vacuity
    // for everything scanned below), and a stranger gets the same 404 as a missing blueprint, on
    // EVERY authoring route, with no provider bytes.
    const ownerView = await (await alice("GET", `/api/authoring/blueprints/${id}`)).text();
    expect(ownerView).toContain("sales.summary");
    const headHash = (JSON.parse(ownerView) as { head: { versionHash: string } }).head.versionHash;
    const strangerRoutes: Array<[string, string, unknown?]> = [
      ["GET", `/api/authoring/blueprints/${id}`],
      ["POST", `/api/authoring/blueprints/${id}/op`, { op: { type: "removeNode", nodeId: "w1" } }],
      ["POST", `/api/authoring/blueprints/${id}/refine`, { instruction: "add a table" }],
      ["POST", `/api/authoring/blueprints/${id}/fork`, {}],
      ["POST", `/api/authoring/blueprints/${id}/scrub`, {}],
      ["POST", `/api/authoring/blueprints/${id}/rebase`, { ontoVersion: headHash }],
      ["GET", `/api/authoring/blueprints/${id}/governance`],
      ["POST", `/api/authoring/blueprints/${id}/presubmit`, {}],
      ["POST", `/api/authoring/blueprints/${id}/approvals`, {}],
      ["GET", `/api/authoring/blueprints/${id}/release-locales`],
      ["POST", `/api/authoring/blueprints/${id}/promote`, {}],
      ["POST", `/api/authoring/blueprints/${id}/rollback`, { versionHash: headHash }],
      ["POST", `/api/authoring/blueprints/${id}/publish`, {}],
      [
        "POST",
        `/api/authoring/blueprints/${id}/bind-tool`,
        { nodeId: "w1", toolName: "sales.summary" },
      ],
      ["POST", `/api/authoring/blueprints/${id}/hydrate`, {}],
      ["GET", `/api/authoring/versions/${encodeURIComponent(headHash)}`],
      ["POST", "/api/authoring/merge", { ourVersion: headHash, theirVersion: headHash }],
    ];
    for (const [method, path, body] of strangerRoutes) {
      const res = await asBob(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      assertPrivate(`${method} ${path} (stranger)`, await res.text());
    }
    const approval = await alice.json<{ approval?: { id: string } }>(
      "POST",
      `/api/authoring/blueprints/${id}/approvals`,
      { quorum: 1, approvers: ["bob"] }
    );
    const approvalId = approval.approval?.id as string;
    const shown = (await (
      await bob("GET", `/api/authoring/approvals/${approvalId}/preview`)
    ).json()) as {
      viewDigest: string;
    };
    await bob.json("POST", `/api/authoring/approvals/${approvalId}/vote`, {
      decision: "approve",
      viewDigest: shown.viewDigest,
    });
    await alice.json("POST", `/api/authoring/blueprints/${id}/promote`, {});
    const { token } = await alice.json<{ token: string }>(
      "POST",
      `/api/authoring/blueprints/${id}/publish`
    );
    const page = await fetch(`${baseUrl}/api/authoring/public/${token}`);
    expect(page.status).toBe(200);
    const pageText = await page.text();
    // The page is the compiled Blueprint + the public handle inventory + data, in the visitor's
    // language — and no provider, tool, script or pin.
    const payload = JSON.parse(pageText) as {
      blueprint: unknown;
      inventory: { handles: unknown[] };
      data: Record<string, unknown>;
      title: string;
    };
    expect(payload.blueprint).toBeDefined();
    expect(payload.inventory.handles).toHaveLength(1);
    expect(Object.keys(payload.data).length).toBe(1);
    expect(payload.title).toBe("Privacy page");
    assertPrivate("GET /api/authoring/public/:token", pageText);

    // The MCP App payload of the same page (and its refresh): the same Blueprint, projected.
    for (const toolName of ["genui_open_dashboard", "genui_dashboard_data"]) {
      const res = await fetch(`${mcpAppsUrl}${toolName === "genui_open_dashboard" ? "" : "/app"}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${MCP_APPS_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: toolName, arguments: { token } },
        }),
      });
      expect(res.status, toolName).toBe(200);
      const text = await res.text();
      const body = JSON.parse(text) as {
        result: {
          structuredContent: { widgets: { data?: unknown }[]; source?: string };
          isError?: boolean;
        };
      };
      expect(body.result.isError, toolName).toBeUndefined();
      expect(body.result.structuredContent.widgets.length, toolName).toBe(1);
      expect(body.result.structuredContent.widgets[0]?.data, toolName).toBeDefined();
      assertPrivate(`MCP ${toolName} (authoring page)`, text);
    }
  });

  it("the live audience: a user's most privileged LIVE link wins; revoking one leaves the others", async () => {
    const recipients = async (token: string) =>
      Number(
        (
          await pool.query<{ n: string }>(
            "SELECT count(*) AS n FROM app.share_recipients WHERE token = $1",
            [token]
          )
        ).rows[0].n
      );
    const snap = (
      await pool.query<{ token: string }>(
        "SELECT token FROM app.share_links WHERE dashboard_id = $1 AND mode = 'snapshot' LIMIT 1",
        [refusedDash]
      )
    ).rows[0].token;
    expect(await recipients(snap)).toBe(0); // the refused snapshot recipient was never recorded

    const fresh = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "a dashboard for the audience",
        requestId: "privacy-audience",
      })
    ).dashboardId;
    const link = async (access: "edit" | "review") =>
      (
        await alice.json<ShareResponse>("POST", `/api/dashboards/${fresh}/share`, {
          mode: "live",
          access,
        })
      ).token;
    const review1 = await link("review");
    const edit = await link("edit");
    const visit = (token: string) =>
      fetch(`${baseUrl}/api/dashboards/${fresh}`, {
        headers: { authorization: `Bearer ${bobToken}`, "x-share-token": token },
      });
    expect((await visit(edit)).status).toBe(200);
    expect((await visit(review1)).status).toBe(200); // revisiting the older review link
    expect((await audienceOf(fresh, ["bob"])).get("bob")?.level).toBe("edit");

    expect((await alice("DELETE", `/api/dashboards/${fresh}/shares/${edit}`)).status).toBe(200);
    expect(await recipients(edit)).toBe(0); // the revoked link's recipients go with it
    expect((await audienceOf(fresh, ["bob"])).get("bob")?.level).toBe("review");

    expect((await alice("DELETE", `/api/dashboards/${fresh}/shares/${review1}`)).status).toBe(200);
    expect((await audienceOf(fresh, ["bob"])).has("bob")).toBe(false);
  });

  it("a COVERED snapshot token keeps what it had (shared 200, dashboard review, hydrate 404, authoring/fork 403); its live seat is re-checked at fan-out", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "a snapshot bob's regions do cover",
      requestId: "privacy-covered",
    });
    const id = gen.dashboardId;
    const snapToken = (
      await alice.json<ShareResponse>("POST", `/api/dashboards/${id}/share`, { mode: "snapshot" })
    ).token;
    const snapshotId = (
      await pool.query<{ snapshot_id: string }>(
        "SELECT snapshot_id FROM app.share_links WHERE token = $1",
        [snapToken]
      )
    ).rows[0].snapshot_id;
    const scope = (regions: string[]) =>
      pool.query("UPDATE app.snapshots SET scope_regions = $2 WHERE id = $1", [
        snapshotId,
        regions,
      ]);
    await scope(["EMEA"]); // a scope Bob (EMEA) covers
    const headers = {
      authorization: `Bearer ${bobToken}`,
      "x-share-token": snapToken,
      "content-type": "application/json",
    };
    expect((await fetch(`${baseUrl}/api/shared/${snapToken}`, { headers })).status).toBe(200);
    const detail = await fetch(`${baseUrl}/api/dashboards/${id}`, { headers });
    expect(detail.status).toBe(200);
    expect(((await detail.json()) as { access: string }).access).toBe("review");
    const hydrate = await fetch(`${baseUrl}/api/hydrate`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        dashboardId: id,
        batchId: "covered",
        shareToken: snapToken,
        requests: (await headView(id)).requests,
      }),
    });
    expect(hydrate.status).toBe(404); // a snapshot's data is frozen in the share: never live
    expect((await fetch(`${baseUrl}/api/dashboards/${id}/authoring`, { headers })).status).toBe(
      403
    );
    const fork = await fetch(`${baseUrl}/api/shared/${snapToken}/fork`, {
      method: "POST",
      headers,
    });
    expect(fork.status).toBe(403);
    expect((await audienceOf(id, ["bob"])).get("bob")?.level).toBe("review");

    // The scope no longer covered (as if Bob's regions were narrowed): the seat is gone at the
    // next fan-out, although the recipient row is still there.
    await scope(["EMEA", "NA"]);
    expect((await audienceOf(id, ["bob"])).has("bob")).toBe(false);
  });
});

describe("ids that name another dashboard's objects are not reachable through this one (final review)", () => {
  it("a comment of dashboard B cannot be resolved or deleted through dashboard A's route", async () => {
    const a = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "comment host A",
        requestId: "privacy-comments-a",
      })
    ).dashboardId;
    const b = (
      await alice.json<GenerateResponse>("POST", "/api/generate", {
        prompt: "comment host B",
        requestId: "privacy-comments-b",
      })
    ).dashboardId;
    const onB = await alice.json<{ id: string }>("POST", `/api/dashboards/${b}/comments`, {
      body: "B's comment",
    });
    // Bob can comment on A (a review share), and tries B's comment id through A.
    const token = (
      await alice.json<ShareResponse>("POST", `/api/dashboards/${a}/share`, {
        mode: "live",
        access: "review",
      })
    ).token;
    const bobToken = await login(baseUrl, "bob");
    const through = (method: string, path: string) =>
      fetch(`${baseUrl}/api/dashboards/${a}${path}`, {
        method,
        headers: { authorization: `Bearer ${bobToken}`, "x-share-token": token },
      });
    expect((await through("POST", `/comments/${onB.id}/resolve`)).status).toBe(404);
    expect((await through("DELETE", `/comments/${onB.id}`)).status).toBe(404);
    const { comments } = await alice.json<{ comments: { id: string; resolved: boolean }[] }>(
      "GET",
      `/api/dashboards/${b}/comments`
    );
    expect(comments.find((c) => c.id === onB.id)).toMatchObject({ resolved: false });
  });
});
