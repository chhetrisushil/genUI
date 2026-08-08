import { describe, expect, it } from "vitest";
import {
  type FilterSource,
  deriveFilterCatalogue,
  filterableParams,
  pruneFilterCatalogue,
} from "./filters.js";

// The tool schemas below mirror the shipped domain tools (region enums, an
// unconstrained category, a granularity enum, from/to anchors) — the filter
// surface is only as good as its reading of them.

const REGIONS = ["APAC", "EMEA", "LATAM", "NA"];

function timeseriesTool(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      __user: { type: "string", description: "reserved: injected by the runtime" },
      from: { type: "string", format: "date-time" },
      to: { type: "string", format: "date-time" },
      granularity: { type: "string", enum: ["hour", "day", "week"], description: "bucket size" },
      region: { type: "string", enum: REGIONS, description: "optional region filter" },
      category: { type: "string", description: "optional product category filter" },
    },
    required: ["from", "to", "granularity"],
  };
}

function inventoryTool(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      __user: { type: "string" },
      region: { type: "string", enum: REGIONS },
      warehouses: { type: "array", items: { type: "string" } },
      limit: { type: "integer" },
    },
    required: ["region"],
  };
}

const CHART: FilterSource = {
  componentId: "trend",
  tool: "sales.revenue_timeseries",
  params: { from: "$now-90d", to: "$now", granularity: "day", region: "EMEA" },
  inputSchema: timeseriesTool(),
};

const TABLE: FilterSource = {
  componentId: "stock",
  tool: "inventory.levels",
  params: { region: "EMEA" },
  inputSchema: inventoryTool(),
};

describe("filterableParams", () => {
  it("is the tool's accepted surface, not just what the plan baked", () => {
    // `category` was never set by the plan; the tool still accepts it.
    expect(filterableParams(CHART).sort()).toEqual(["category", "granularity", "region"]);
  });

  it("excludes the reserved param and the time anchors", () => {
    const names = filterableParams(CHART);
    expect(names).not.toContain("__user");
    expect(names).not.toContain("from");
    expect(names).not.toContain("to");
  });

  it("excludes an argument fed by another node — overriding it breaks the DAG", () => {
    const chained: FilterSource = {
      ...CHART,
      params: { ...CHART.params, category: "{{nodes.top.output.rows[0].category}}" },
    };
    expect(filterableParams(chained)).not.toContain("category");
    expect(filterableParams(chained)).toContain("region");
  });
});

describe("deriveFilterCatalogue", () => {
  const catalogue = deriveFilterCatalogue([CHART, TABLE]);
  const byName = Object.fromEntries(
    catalogue.byComponent.trend.concat(catalogue.byComponent.stock).map((f) => [f.name, f])
  );

  it("promotes a parameter accepted by two widgets to dashboard level", () => {
    const region = catalogue.dashboard.find((f) => f.name === "region");
    expect(region).toMatchObject({
      scope: "dashboard",
      kind: "enum",
      control: "param",
      options: REGIONS,
      required: true, // inventory.levels requires it
      value: "EMEA",
    });
    expect(region?.appliesTo.sort()).toEqual(["stock", "trend"]);
  });

  it("keeps a parameter only one widget accepts at widget level", () => {
    expect(catalogue.dashboard.map((f) => f.name)).not.toContain("granularity");
    expect(byName.granularity).toMatchObject({
      scope: "widget",
      kind: "enum",
      options: ["day", "hour", "week"],
      appliesTo: ["trend"],
      value: "day",
    });
    expect(catalogue.byComponent.stock.map((f) => f.name)).not.toContain("granularity");
  });

  it("captures a filter the plan never baked, with no value", () => {
    expect(byName.category).toMatchObject({ name: "category", kind: "text", scope: "widget" });
    expect(byName.category.value).toBeUndefined();
  });

  it("models the window as ONE dashboard control, not two opaque params", () => {
    const time = catalogue.dashboard.find((f) => f.name === "timeRange");
    expect(time).toMatchObject({ kind: "daterange", control: "timeRange", required: true });
    expect(catalogue.dashboard.map((f) => f.name)).not.toContain("from");
  });

  it("types a list-valued parameter as multi", () => {
    expect(byName.warehouses).toMatchObject({ multi: true, scope: "widget" });
  });

  it("carries a number parameter through as a number, not an enum", () => {
    expect(byName.limit).toMatchObject({ kind: "number", scope: "widget" });
    expect(byName.limit.options).toBeUndefined();
  });

  it("never presents a closed list when one widget accepts anything", () => {
    // Same parameter name, constrained on one widget and free on the other:
    // offering the enum as the domain would reject values the free tool accepts.
    const loose: FilterSource = {
      componentId: "loose",
      tool: "search.orders",
      params: {},
      inputSchema: { type: "object", properties: { region: { type: "string" } } },
    };
    const mixed = deriveFilterCatalogue([CHART, loose]);
    const region = mixed.dashboard.find((f) => f.name === "region");
    expect(region?.kind).toBe("text");
    expect(region?.options).toEqual(REGIONS); // still offered as suggestions
  });

  it("indexes every widget, including one with no filters at all", () => {
    const staticish: FilterSource = {
      componentId: "plain",
      tool: "regions.list",
      params: {},
      inputSchema: { type: "object", properties: { __user: { type: "string" } } },
    };
    const catalogue = deriveFilterCatalogue([staticish]);
    expect(catalogue.byComponent).toEqual({ plain: [] });
    expect(catalogue.dashboard).toEqual([]);
  });

  it("humanizes a snake_case parameter into a label", () => {
    const c = deriveFilterCatalogue([
      {
        componentId: "w",
        tool: "t",
        params: {},
        inputSchema: { type: "object", properties: { product_category: { type: "string" } } },
      },
    ]);
    expect(c.byComponent.w[0].label).toBe("Product category");
  });
});

describe("pruneFilterCatalogue", () => {
  const catalogue = deriveFilterCatalogue([CHART, TABLE]);

  it("demotes a filter to widget scope once only one widget is left", () => {
    const pruned = pruneFilterCatalogue(catalogue, ["trend"]);
    expect(pruned?.dashboard.map((f) => f.name)).toEqual(["timeRange"]); // window stays page-level
    const region = pruned?.byComponent.trend.find((f) => f.name === "region");
    expect(region).toMatchObject({ scope: "widget", appliesTo: ["trend"] });
    expect(pruned?.byComponent.stock).toBeUndefined();
  });

  it("drops a filter no surviving widget accepts", () => {
    const pruned = pruneFilterCatalogue(catalogue, ["stock"]);
    // stock keeps everything ITS tool accepts…
    expect(pruned?.byComponent.stock.map((f) => f.name).sort()).toEqual([
      "limit",
      "region",
      "warehouses",
    ]);
    // …and region is no longer a page-level control, with one widget left.
    expect(pruned?.dashboard).toEqual([]);
    // granularity and the window belonged to the chart alone.
    expect(JSON.stringify(pruned)).not.toContain("granularity");
    expect(JSON.stringify(pruned)).not.toContain("timeRange");
  });

  it("returns nothing when every filterable widget is gone", () => {
    expect(pruneFilterCatalogue(catalogue, [])).toBeUndefined();
    expect(pruneFilterCatalogue(undefined, ["trend"])).toBeUndefined();
  });

  it("is a no-op when nothing was removed", () => {
    expect(pruneFilterCatalogue(catalogue, ["trend", "stock"])).toEqual(catalogue);
  });

  it("keeps a page-level filter page-level while two widgets still accept it", () => {
    const pruned = pruneFilterCatalogue(catalogue, ["trend", "stock"]);
    expect(pruned?.dashboard.map((f) => f.name)).toContain("region");
  });
});
