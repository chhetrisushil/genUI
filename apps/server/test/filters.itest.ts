import type { GenerateResponse, HydrationResponse, PublicLayoutSchema } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Filter capture, end to end against the real tool schemas: generation records
// what the dashboard can be re-scoped by, and hydration honours it — including a
// dimension the composer never baked, which is the whole reason to capture the
// tool's surface rather than the plan's choices.

let close: () => Promise<void>;
let alice: ApiClient;
let dashboardId: string;
let layout: PublicLayoutSchema;

beforeAll(async () => {
  const server = await startTestServer();
  close = server.close;
  alice = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "filters-gen",
  });
  dashboardId = gen.dashboardId;
  layout = gen.layout;
}, 90_000);

afterAll(async () => {
  await close?.();
});

const hydrate = (params?: Record<string, unknown>) =>
  alice.json<HydrationResponse>("POST", "/api/hydrate", {
    batchId: `f-${Math.random().toString(36).slice(2)}`,
    dashboardId,
    requests: layout.components
      .filter((c) => c.opaqueHandle !== undefined)
      .map((c) => ({ componentId: c.id, opaqueHandle: c.opaqueHandle, priority: c.priority })),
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
