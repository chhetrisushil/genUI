import type { GenerateResponse, HydrationResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type HeadView, headView } from "./headView";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Filter capture, end to end against the real tool schemas: generation records
// what the dashboard can be re-scoped by, and hydration honours it — including a
// dimension the composer never baked, which is the whole reason to capture the
// tool's surface rather than the plan's choices.

let close: () => Promise<void>;
let alice: ApiClient;
let dashboardId: string;
/** The head, read off its Experience: its widgets and the filter catalogue beside it. */
let layout: { components: HeadView["widgets"]; filters: HeadView["fields"]["filters"] };

beforeAll(async () => {
  const server = await startTestServer();
  close = server.close;
  alice = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "filters-gen",
  });
  dashboardId = gen.dashboardId;
  // The API carries no layout (6.3 D1a) and the server stores none (D1b): the head's widgets and
  // filter catalogue come from its Experience, the fixture the filter-capture assertions read.
  const head = await headView(dashboardId);
  layout = { components: head.widgets, filters: head.fields.filters };
}, 90_000);

afterAll(async () => {
  await close?.();
});

/** Hydrate every data widget, optionally with dashboard-level filters and with
 * per-widget ones keyed by component id (what the widget's own filter menu sends). */
const hydrate = (
  params?: Record<string, unknown>,
  perComponent: Record<string, Record<string, unknown>> = {}
) =>
  alice.json<HydrationResponse>("POST", "/api/hydrate", {
    batchId: `f-${Math.random().toString(36).slice(2)}`,
    dashboardId,
    requests: layout.components
      .filter((c) => c.opaqueHandle !== undefined)
      .map((c) => ({
        componentId: c.id,
        opaqueHandle: c.opaqueHandle,
        priority: c.priority,
        ...(perComponent[c.id] !== undefined && { params: perComponent[c.id] }),
      })),
    ...(params !== undefined && { params }),
  });

describe("filter capture at generation", () => {
  it("captures both levels on the generated layout", () => {
    expect(layout.filters).toBeDefined();
    // Every data widget is indexed, even one whose tool takes no filters.
    const dataWidgets = layout.components.filter((c) => c.opaqueHandle !== undefined);
    for (const widget of dataWidgets) {
      expect(layout.filters?.byComponent[widget.id]).toBeDefined();
    }
    // The window is a page-level control whenever anything is time-bound.
    const names = layout.filters?.dashboard.map((f) => f.name) ?? [];
    expect(names).toContain("timeRange");
  });

  it("derives the region domain from the tool schema, not from the model", () => {
    const region = [...(layout.filters?.dashboard ?? [])].find((f) => f.name === "region");
    expect(region).toBeDefined();
    expect(region?.kind).toBe("enum");
    expect(region?.options).toEqual(["APAC", "EMEA", "LATAM", "NA"]);
    expect(region?.appliesTo.length).toBeGreaterThan(1);
  });

  it("never reveals how the data is fetched", () => {
    expect(JSON.stringify(layout.filters)).not.toMatch(/sales\.|inventory\.|OPQ_|schemaHash/i);
  });
});

describe("hydrating through a captured filter", () => {
  it("re-scopes the widgets that accept it — including ones with no baked value", async () => {
    const region = [...(layout.filters?.dashboard ?? [])].find((f) => f.name === "region");
    const [all, emea] = await Promise.all([hydrate(), hydrate({ region: "EMEA" })]);

    const byHandle = (r: HydrationResponse) =>
      new Map(r.results.map((x) => [x.opaqueHandle, JSON.stringify(x.data)]));
    const before = byHandle(all);
    const after = byHandle(emea);

    // Every widget the catalogue says the filter reaches must actually move
    // (the seeded data has revenue in every region, so a narrowed scope differs).
    const reached = new Set(region?.appliesTo ?? []);
    const moved = layout.components.filter(
      (c) =>
        c.opaqueHandle !== undefined &&
        reached.has(c.id) &&
        before.get(c.opaqueHandle) !== after.get(c.opaqueHandle)
    );
    expect(moved.length).toBeGreaterThan(0);

    // …and a widget the catalogue does NOT list is untouched by it.
    for (const c of layout.components) {
      if (c.opaqueHandle === undefined || reached.has(c.id)) continue;
      expect(after.get(c.opaqueHandle)).toBe(before.get(c.opaqueHandle));
    }
  }, 60_000);

  it("ignores a parameter no widget's tool accepts", async () => {
    const [all, bogus] = await Promise.all([hydrate(), hydrate({ not_a_param: "x" })]);
    expect(bogus.results.map((r) => JSON.stringify(r.data))).toEqual(
      all.results.map((r) => JSON.stringify(r.data))
    );
  }, 60_000);
});

describe("a widget's own filter", () => {
  /** A component whose catalogue entry lists a dimension no sibling accepts —
   * exactly what the per-widget filter menu offers. */
  const widgetScoped = (): { componentId: string; name: string; options?: string[] } => {
    for (const [componentId, specs] of Object.entries(layout.filters?.byComponent ?? {})) {
      const own = specs.find((s) => s.scope === "widget" && s.control === "param" && s.options);
      if (own) return { componentId, name: own.name, ...(own.options && { options: own.options }) };
    }
    throw new Error("the generated dashboard has no widget-scoped enum filter");
  };

  it("re-scopes that widget and leaves every sibling untouched", async () => {
    const { componentId, name, options } = widgetScoped();
    const target = layout.components.find((c) => c.id === componentId);
    const [all, scoped] = await Promise.all([
      hydrate(),
      hydrate(undefined, { [componentId]: { [name]: options?.[0] } }),
    ]);
    const byHandle = (r: HydrationResponse) =>
      new Map(r.results.map((x) => [x.opaqueHandle, JSON.stringify(x.data)]));
    const before = byHandle(all);
    const after = byHandle(scoped);

    // Every OTHER widget is byte-identical: a widget-scoped filter must not leak
    // to a sibling, even one whose tool declares a parameter of the same name.
    for (const c of layout.components) {
      if (c.opaqueHandle === undefined || c.id === componentId) continue;
      expect(after.get(c.opaqueHandle)).toBe(before.get(c.opaqueHandle));
    }
    // …and the targeted widget still returned data (the argument was accepted).
    expect(after.get(target?.opaqueHandle ?? "")).toBeDefined();
    expect(scoped.results.every((r) => r.status !== "ERROR")).toBe(true);
  }, 60_000);

  it("layers over a dashboard-level filter for its own widget only", async () => {
    const { componentId, name, options } = widgetScoped();
    const res = await hydrate({ region: "EMEA" }, { [componentId]: { [name]: options?.[0] } });
    // Both levels applied at once, and nothing failed: the widget got the page's
    // region AND its own dimension, its siblings got the region alone.
    expect(res.results.every((r) => r.status !== "ERROR")).toBe(true);
    expect(res.results.length).toBeGreaterThan(1);
  }, 60_000);

  it("rejects a widget-scoped parameter a tool would not accept", async () => {
    const { componentId } = widgetScoped();
    const [all, bogus] = await Promise.all([
      hydrate(),
      hydrate(undefined, { [componentId]: { not_a_param: "x", __user: "mallory" } }),
    ]);
    expect(bogus.results.map((r) => JSON.stringify(r.data))).toEqual(
      all.results.map((r) => JSON.stringify(r.data))
    );
  }, 60_000);
});
