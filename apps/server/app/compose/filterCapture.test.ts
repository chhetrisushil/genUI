import { describe, expect, it } from "vitest";
import { planToArtifacts } from "./publicLayout";
import type { ComposePlan } from "./validate";

// Generation captures the dashboard's filter surface from the tool schemas it
// binds to. What matters at this seam: the catalogue reaches the PUBLIC layout
// (a viewer has to see the dimensions to pick one), each node carries its own
// accepted set for hydrate-time enforcement, and neither leaks how the data is
// fetched.

const SCHEMAS = new Map<string, Record<string, unknown>>([
  [
    "sales.revenue_timeseries",
    {
      type: "object",
      properties: {
        __user: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        granularity: { type: "string", enum: ["hour", "day", "week"] },
        region: { type: "string", enum: ["NA", "EMEA"] },
        category: { type: "string" },
      },
      required: ["from", "to", "granularity"],
    },
  ],
  [
    "inventory.levels",
    {
      type: "object",
      properties: { __user: { type: "string" }, region: { type: "string", enum: ["NA", "EMEA"] } },
      required: ["region"],
    },
  ],
]);

const PINS = new Map([
  ["sales.revenue_timeseries", "h1"],
  ["inventory.levels", "h2"],
]);

function plan(): ComposePlan {
  return {
    summary: "sales and stock",
    components: [
      {
        id: "trend",
        type: "timeseries_chart",
        title: "Revenue",
        role: "what",
        position: { x: 0, y: 0, w: 8, h: 4 },
        priority: "P0",
        dataPlan: {
          tool: "sales.revenue_timeseries",
          params: { from: "$now-30d", to: "$now", granularity: "day" },
          dependsOn: [],
        },
      },
      {
        id: "stock",
        type: "data_table",
        title: "Stock",
        role: "why",
        position: { x: 8, y: 0, w: 4, h: 4 },
        priority: "P1",
        dataPlan: { tool: "inventory.levels", params: { region: "NA" }, dependsOn: [] },
      },
      {
        id: "note",
        type: "note",
        title: "Takeaway",
        role: "why",
        position: { x: 0, y: 4, w: 12, h: 2 },
        priority: "P2",
        config: { text: "steady" },
      },
    ],
  } as ComposePlan;
}

describe("filter capture at generation", () => {
  const { layout, manifest } = planToArtifacts(plan(), "bp_1", "Sales", PINS, SCHEMAS);

  it("puts the shared dimension at dashboard level and the rest at widget level", () => {
    expect(layout.filters?.dashboard.map((f) => f.name).sort()).toEqual(["region", "timeRange"]);
    expect(layout.filters?.byComponent.trend.map((f) => f.name).sort()).toEqual([
      "category",
      "granularity",
      "region",
      "timeRange",
    ]);
    expect(layout.filters?.byComponent.stock.map((f) => f.name)).toEqual(["region"]);
  });

  it("gives a static widget no entry — it never hydrates, so nothing filters it", () => {
    expect(layout.filters?.byComponent.note).toBeUndefined();
  });

  it("records each node's accepted set, which is what hydration enforces against", () => {
    const trend = manifest.nodes.find((n) => n.componentId === "trend");
    expect(trend?.filterable?.sort()).toEqual(["category", "granularity", "region"]);
    // `category` is accepted but unbaked — capture is about the tool's surface,
    // not the plan's choices.
    expect(trend?.params.category).toBeUndefined();
  });

  it("keeps the catalogue free of anything that says how data is fetched", () => {
    const serialized = JSON.stringify(layout.filters);
    expect(serialized).not.toMatch(/sales\.|inventory\.|tool|OPQ_|schemaHash/i);
  });

  it("emits no catalogue at all when schemas are not supplied", () => {
    expect(planToArtifacts(plan(), "bp_1", "Sales", PINS).layout.filters).toBeUndefined();
  });
});
