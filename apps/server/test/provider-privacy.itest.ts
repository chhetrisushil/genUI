import type {
  AuthoringView,
  CheckpointDetail,
  ExperimentSummary,
  GenerateResponse,
  PublishResponse,
  ShareResponse,
} from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Spec §3.3 + user ruling P8: providers — tool names, arguments, scripts, schema pins — never
// reach a VIEWER-FACING response. Each response below is scanned for the spec's field names AND
// for provider CONTENT: the offline tools' ids, the Named reshaper keys, a reshape script's source,
// the reserved `__user` argument, the generate prompt, and — read back from the owner's own
// developer view — every schema pin, reshape script body and distinctive argument value this
// dashboard's providers actually carry. The developer view (`/authoring`) is the one explicit
// exemption: the OWNER and its EDITORS (genUI's `canEdit` — owner, or a live edit share) see it;
// a viewer (a review share, any snapshot share) or a stranger gets 403 and no provider bytes; no
// session is 401; the public plane has no route to it.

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
const PROMPT_TEXT = /privacy walrus audit/;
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
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  bob = apiClient(baseUrl, await login(baseUrl, "bob"));
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: PROMPT,
    requestId: "privacy-gen",
  });
  dashboardId = gen.dashboardId;
  requests = gen.layout.components.flatMap((c) =>
    c.opaqueHandle === undefined
      ? []
      : [{ componentId: c.id, opaqueHandle: c.opaqueHandle, priority: c.priority }]
  );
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
    { ops: [{ op: "move", componentId: "revenue_summary", x: 0, y: 12 }], label: "move" }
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
      // A snapshot's data is frozen in the share itself: it never hydrates live (404).
      expect(res.status, `${mode}: ${body}`).toBe(mode === "live" ? 200 : 404);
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
