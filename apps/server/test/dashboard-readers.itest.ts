import type {
  AuthoringView,
  CodegenResult,
  ExperimentSummary,
  GenerateResponse,
  PublicPageResponse,
  PublishResponse,
  ServeVariantResponse,
  SharedViewResponse,
} from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flattenWidgets } from "../app/experience/blueprintWidgets";
import { boundNodeById, semanticNodes } from "../app/experience/providerView";
import { experienceOf, loadScriptSources } from "../app/services/experience";
import { getHead } from "../app/store/dashboards";
import { ensureDurableContent } from "./headView";
import { type ApiClient, MCP_APPS_TOKEN, apiClient, login, startTestServer } from "./server";

// Slice 6.2, R1 — the dashboard-path readers that used to read the legacy `layout`/`manifest`
// columns now read the Experience / the compiled Blueprint. Each is checked here against what the
// head's Experience says, so a port that drifts is caught, and against the
// public page, so the MCP App / A2UI / codegen show exactly what a viewer is served.

let baseUrl: string;
let mcpUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let dashboardId: string;
let publicToken: string;

beforeAll(async () => {
  ensureDurableContent();
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  mcpUrl = server.mcpAppsUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "readers-gen",
  });
  dashboardId = gen.dashboardId;
  const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${dashboardId}/publish`);
  publicToken = pub.publicToken as string;
}, 90_000);

afterAll(async () => {
  await close?.();
});

const view = () => alice.json<AuthoringView>("GET", `/api/dashboards/${dashboardId}/authoring`);

describe("the developer view, read off the Experience", () => {
  it("lists every component with the provider the Experience has for it", async () => {
    const { components, catalog } = await view();
    const head = await getHead(dashboardId);
    if (head === undefined) throw new Error("no head");
    const ce = await experienceOf(head);
    if (ce === undefined) throw new Error("head has no Experience");
    const nodes = semanticNodes(ce.experience);
    const sources = await loadScriptSources(ce.experience);
    expect(components.length).toBe(nodes.length);
    expect(catalog.length).toBeGreaterThan(0);
    let bound = 0;
    for (const c of components) {
      const node = nodes.find((x) => x.id === c.componentId);
      expect(node, c.componentId).toBeDefined();
      expect(c.type).toBe(node?.type);
      expect(c.outputHandle).toBe(node?.binding?.handle ?? "");
      // The provider's own step is the LAST of its execution graph; read straight off the spec.
      const spec =
        node?.binding === undefined ? undefined : ce.experience.providers[node.binding.handle];
      const step = spec?.executionGraph[spec.executionGraph.length - 1];
      if (step === undefined) {
        expect(c.tool).toBe("");
        continue;
      }
      bound++;
      expect(c.tool).toBe(step.toolName);
      expect(c.dependsOn).toEqual(step.dependsOn);
      expect(c.expectedSchemaHash).toBe(step.toolSchemaHash);
      const script =
        spec?.reshaping.engine === "QuickJS" ? sources.get(spec.reshaping.scriptRef) : undefined;
      expect(c.reshape).toBe(script ? "script" : "builtin");
      expect(c.reshapeScript).toBe(script ?? "");
    }
    expect(bound).toBeGreaterThan(3);
    // The one LLM-authored reshaper (stock health) is a script, read back from the content store.
    expect(components.some((c) => c.reshape === "script" && c.reshapeScript.length > 0)).toBe(true);
  });
});

describe("remap, as a provider swap on the Experience", () => {
  it("repoints one widget, keeps every other, and the head's Experience agrees", async () => {
    const before = await view();
    const target = before.components.find((c) => c.tool === "sales.summary");
    if (target === undefined) throw new Error("no sales.summary widget");
    const others = before.components.filter((c) => c.componentId !== target.componentId);
    const headBefore = await getHead(dashboardId);

    const params = { from: "$now-7d", to: "$now" };
    const out = await alice.json<{ checkpointId: string; data: Record<string, unknown> }>(
      "POST",
      `/api/dashboards/${dashboardId}/components/${target.componentId}/remap`,
      { tool: "sales.summary", params }
    );
    expect(Object.keys(out.data)).toEqual([target.outputHandle]);

    const after = await view();
    const changed = after.components.find((c) => c.componentId === target.componentId);
    expect(changed?.params).toMatchObject(params);
    expect(changed?.dependsOn).toEqual([]);
    for (const o of others)
      expect(after.components.find((c) => c.componentId === o.componentId)).toEqual(o);

    const head = await getHead(dashboardId);
    expect(head?.id).toBe(out.checkpointId);
    expect(head?.kind).toBe("remap");
    expect(head?.versionHash).toBeDefined();
    expect(head?.versionHash).not.toBe(headBefore?.versionHash);
    // The head's own Experience carries the same remap (its provider step's arguments).
    const ce = head === undefined ? undefined : await experienceOf(head);
    const bound = ce === undefined ? undefined : boundNodeById(ce.experience, target.componentId);
    expect(bound?.step.arguments).toMatchObject(params);
  });

  it("is refused for a component with no data source (404) and an unknown tool (400)", async () => {
    const { components } = await view();
    const unbound = components.find((c) => c.tool === "");
    if (unbound !== undefined) {
      const res = await alice(
        "POST",
        `/api/dashboards/${dashboardId}/components/${unbound.componentId}/remap`,
        { tool: "sales.summary", params: {} }
      );
      expect(res.status).toBe(404);
    }
    const bound = components.find((c) => c.tool !== "") as AuthoringView["components"][number];
    const bad = await alice(
      "POST",
      `/api/dashboards/${dashboardId}/components/${bound.componentId}/remap`,
      { tool: "nope.nothing", params: {} }
    );
    expect(bad.status).toBe(400);
  });
});

describe("a widget A/B variant, built on the Experience", () => {
  it("B differs from A only in the tested widget; the mainline head does not move", async () => {
    const headBefore = await getHead(dashboardId);
    const exp = await alice.json<ExperimentSummary>(
      "POST",
      `/api/dashboards/${dashboardId}/widget-experiments`,
      {
        componentId: "revenue_summary",
        name: "retitle",
        goal: "click",
        split: 50,
        variant: { title: "Variant B revenue" },
      }
    );
    expect(exp.scope).toBe("widget");
    expect((await getHead(dashboardId))?.id).toBe(headBefore?.id); // detached
    const serve = async (variantWanted: "A" | "B") => {
      for (let i = 0; i < 200; i++) {
        const r = await alice.json<ServeVariantResponse>(
          "GET",
          `/api/experiments/${exp.id}/serve?user=visitor-${i}`
        );
        if (r.variant === variantWanted) return r;
      }
      throw new Error(`no visitor bucketed into ${variantWanted}`);
    };
    const a = await serve("A");
    const b = await serve("B");
    const titles = (r: ServeVariantResponse) =>
      Object.fromEntries(flattenWidgets(r.blueprint).map((f) => [f.widget.id, f.widget.title]));
    expect(titles(b).revenue_summary).toBe("Variant B revenue");
    expect(titles(a).revenue_summary).not.toBe("Variant B revenue");
    const { revenue_summary: _a, ...restA } = titles(a);
    const { revenue_summary: _b, ...restB } = titles(b);
    expect(restB).toEqual(restA);
    // A viewer is served the wire and a title — no legacy layout.
    for (const r of [a, b]) {
      expect((r as { layout?: unknown }).layout).toBeUndefined();
      expect(r.title).toBe(r.dashboard.title);
    }
  });

  it("a changed tool + widget type rebuilds the provider (a built-in reshaper, no code)", async () => {
    const exp = await alice.json<ExperimentSummary>(
      "POST",
      `/api/dashboards/${dashboardId}/widget-experiments`,
      {
        componentId: "revenue_summary",
        name: "as bars",
        goal: "click",
        split: 50,
        variant: { type: "bar_chart", tool: "sales.revenue_by_region", title: "By region" },
      }
    );
    const served = async () => {
      for (let i = 0; i < 200; i++) {
        const r = await alice.json<ServeVariantResponse>(
          "GET",
          `/api/experiments/${exp.id}/serve?user=bars-${i}`
        );
        if (r.variant === "B") return r;
      }
      throw new Error("no B visitor");
    };
    const b = await served();
    const widget = flattenWidgets(b.blueprint).find((f) => f.widget.id === "revenue_summary");
    expect(widget?.widget.source?.type).toBe("bar_chart");
    expect(widget?.widget.title).toBe("By region");
  });
});

describe("viewer-facing responses carry the wire, not the layout", () => {
  it("the public page", async () => {
    const page = (await (
      await fetch(`${baseUrl}/api/public/pages/${publicToken}`)
    ).json()) as PublicPageResponse;
    expect((page as { layout?: unknown }).layout).toBeUndefined();
    expect(page.title).toBe(page.dashboard.title);
    expect(flattenWidgets(page.blueprint).length).toBeGreaterThan(3);
  });

  it("the application nav titles a page from its published checkpoint", async () => {
    const slug = `r1-nav-${Date.now()}`;
    const app = await alice.json<{ id: string }>("POST", "/api/applications", {
      name: "R1 nav",
      slug,
    });
    await alice.json("PATCH", `/api/dashboards/${dashboardId}/application`, {
      applicationId: app.id,
    });
    await alice.json("POST", `/api/applications/${app.id}/nav`, {
      nav: [{ dashboardId, label: "Home" }],
    });
    const { nav } = (await (await fetch(`${baseUrl}/api/public/apps/${slug}/nav`)).json()) as {
      nav: { label: string; title: string }[];
    };
    const page = (await (
      await fetch(`${baseUrl}/api/public/pages/${publicToken}`)
    ).json()) as PublicPageResponse;
    expect(nav).toHaveLength(1);
    expect(nav[0].title.length).toBeGreaterThan(0);
    expect(nav[0].title).toBe(page.dashboard.title);
  });

  it("a live share", async () => {
    const share = await alice.json<{ token: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/share`,
      { mode: "live" }
    );
    const shared = await alice.json<SharedViewResponse>("GET", `/api/shared/${share.token}`);
    expect((shared as { layout?: unknown }).layout).toBeUndefined();
    expect(shared.title).toBe(shared.dashboard.title);
    expect(flattenWidgets(shared.blueprint).length).toBeGreaterThan(3);
  });
});

describe("the egresses show exactly what the public page serves", () => {
  let page: PublicPageResponse;
  beforeAll(async () => {
    page = (await (
      await fetch(`${baseUrl}/api/public/pages/${publicToken}`)
    ).json()) as PublicPageResponse;
  });

  it("the MCP App payload: the same widgets, titled as the page titles them", async () => {
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${MCP_APPS_TOKEN}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "genui_open_dashboard", arguments: { token: publicToken } },
      }),
    });
    const body = (await res.json()) as {
      result: {
        structuredContent: {
          title: string;
          widgets: { id: string; title?: string; type: string; data?: unknown }[];
        };
      };
    };
    const payload = body.result.structuredContent;
    expect(payload.title).toBe(page.dashboard.title);
    const flat = flattenWidgets(page.blueprint);
    expect(payload.widgets.map((w) => w.id).sort()).toEqual(flat.map((f) => f.widget.id).sort());
    for (const w of payload.widgets) {
      const f = flat.find((x) => x.widget.id === w.id);
      expect(w.title, w.id).toBe(f?.widget.title);
      expect(w.type, w.id).toBe(f?.widget.source?.type);
    }
    expect(payload.widgets.some((w) => w.data !== undefined)).toBe(true);
  });

  it("the A2UI surface: one component per widget, the page's title, data seeded", async () => {
    const msg = await alice.json<{
      createSurface: {
        components: { id: string; title?: string; component: string }[];
        dataModel: Record<string, unknown>;
        surfaceProperties: { agentDisplayName: string };
      };
    }>("GET", `/api/a2ui/dashboards/${dashboardId}`);
    const cs = msg.createSurface;
    const flat = flattenWidgets(page.blueprint);
    // The head moved on (remap + a variant), so compare structure, not the page's exact set.
    expect(cs.components.filter((c) => c.id !== "root").length).toBeGreaterThan(3);
    expect(cs.surfaceProperties.agentDisplayName).toBe(page.dashboard.title);
    expect(Object.values(cs.dataModel).some((v) => v !== null)).toBe(true);
    for (const c of cs.components.filter((x) => x.id !== "root")) {
      const f = flat.find((x) => x.widget.id === c.id);
      if (f !== undefined) expect(c.component).toBe(f.widget.source?.type);
    }
  });

  it("codegen: html and react from the same Blueprint; the changelist is titled by it", async () => {
    const html = await alice.json<CodegenResult>("POST", `/api/dashboards/${dashboardId}/codegen`, {
      target: "html",
    });
    const flat = flattenWidgets(page.blueprint);
    const text = html.files[0].contents;
    expect(text).toContain(`<title>${page.dashboard.title.replace("&", "&amp;")}</title>`);
    for (const f of flat.slice(0, 3))
      if (f.widget.title !== undefined)
        expect(text).toContain((f.widget.title as string).replace("&", "&amp;"));
    const react = await alice.json<CodegenResult>(
      "POST",
      `/api/dashboards/${dashboardId}/codegen`,
      { target: "react" }
    );
    expect(react.files.length).toBe(5);
    const cl = await alice.json<{ title: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/changelists`,
      { target: "html", team: "web-platform" }
    );
    expect(cl.title).toContain(page.dashboard.title);
  });
});

describe("the display-edit rules", () => {
  it("a loom-ui setProps on a display key must be a string array (400), like /edit", async () => {
    const res = await alice("PATCH", `/api/dashboards/${dashboardId}/layout`, {
      ops: [{ type: "setProps", nodeId: "low_stock", patch: { hiddenColumns: "Category" } }],
      label: "hide",
    });
    expect(res.status).toBe(400);
  });

  it("a valid display setProps lands, and is recorded in the chat like a deterministic edit", async () => {
    const before = await alice.json<{ messages: unknown[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/chat`
    );
    const res = await alice("PATCH", `/api/dashboards/${dashboardId}/layout`, {
      ops: [{ type: "setProps", nodeId: "low_stock", patch: { hiddenColumns: ["Category"] } }],
      label: "hide Category",
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await alice.json<{ messages: unknown[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/chat`
    );
    expect(after.messages.length).toBe(before.messages.length + 2);
  });
});
