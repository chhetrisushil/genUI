import { describe, expect, it } from "vitest";
import type { FormField } from "./api.js";
import {
  type FilterCatalogue,
  type FilterSource,
  type FilterSpec,
  deriveFilterCatalogue,
  filterField,
  filterFields,
  filterParams,
  filterableParams,
  paramFilters,
  pruneFilterCatalogue,
  timeRangeFilter,
  withoutDependentFilters,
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

  it("excludes a list whose items are fed by another node, and never shows the templates as a value", () => {
    // The offline plan's `skus: ["{{nodes.top_products.output.rows[0].sku}}", …]`: a template
    // inside a list is still a graph edge, and its text names a node and a field path — provider
    // content a viewer's filter bar must never carry (spec §3.3).
    const chained: FilterSource = {
      ...TABLE,
      params: {
        region: "EMEA",
        warehouses: ["{{nodes.top.output.rows[0].wh}}", "{{nodes.top.output.rows[1].wh}}"],
      },
    };
    expect(filterableParams(chained)).not.toContain("warehouses");
    expect(filterableParams(chained)).toContain("region");
    const catalogue = deriveFilterCatalogue([chained]);
    expect(JSON.stringify(catalogue)).not.toContain("{{nodes.");
    expect(catalogue.byComponent.stock.map((f) => f.name)).not.toContain("warehouses");
  });
});

describe("withoutDependentFilters", () => {
  const stored = (): FilterCatalogue => {
    const leaked: FilterSpec = {
      name: "skus",
      label: "Skus",
      kind: "text",
      control: "param",
      multi: true,
      required: false,
      appliesTo: ["stock", "low"],
      scope: "dashboard",
      value: ["{{nodes.top_products.output.rows[0].sku}}"],
    };
    const region: FilterSpec = {
      name: "region",
      label: "Region",
      kind: "enum",
      control: "param",
      required: false,
      appliesTo: ["stock"],
      scope: "widget",
      value: "EMEA",
    };
    return { dashboard: [leaked], byComponent: { stock: [leaked, region], low: [leaked] } };
  };

  it("drops a stored filter whose value is a node template (a catalogue captured before the fix)", () => {
    const out = withoutDependentFilters(stored());
    expect(JSON.stringify(out)).not.toContain("{{nodes.");
    expect(out?.dashboard).toEqual([]);
    expect(out?.byComponent.stock.map((f) => f.name)).toEqual(["region"]);
    expect(out?.byComponent.low).toEqual([]);
  });

  it("returns the same catalogue when nothing is dependent", () => {
    const clean = deriveFilterCatalogue([CHART, TABLE]);
    expect(withoutDependentFilters(clean)).toBe(clean);
    expect(withoutDependentFilters(undefined)).toBeUndefined();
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

// ── Rendering the catalogue ──────────────────────────────────────────────────
// The projection from a captured filter to the control that sets it, and back
// from what the viewer picked to the hydrate `params` wire shape.

describe("filterField", () => {
  const catalogue = deriveFilterCatalogue([CHART, TABLE]);
  const specOf = (name: string): FilterSpec => {
    const spec = [...catalogue.byComponent.trend, ...catalogue.byComponent.stock].find(
      (f) => f.name === name
    );
    if (spec === undefined) throw new Error(`no spec ${name}`);
    return spec;
  };

  it("gives an optional enum a blank choice, so a filter can be cleared", () => {
    // The chart alone: its tool leaves `region` optional (the inventory tool
    // requires one, which is the next case).
    const region = deriveFilterCatalogue([CHART]).byComponent.trend.find(
      (f) => f.name === "region"
    );
    const field = filterField(region as FilterSpec);
    expect(field.kind).toBe("select");
    expect(field.options?.[0]).toBe(""); // "All"
    expect(field.options).toEqual(["", ...REGIONS]);
    expect(field.default).toBe("EMEA"); // what generation baked
  });

  it("withholds that choice when any accepting widget requires the dimension", () => {
    // `granularity` is required by the timeseries tool; `region` by inventory's,
    // which makes the page-level region control required too.
    for (const name of ["granularity", "region"]) {
      const field = filterField(specOf(name));
      expect(field.required).toBe(true);
      expect(field.options).not.toContain("");
    }
    expect(filterField(specOf("granularity")).options).toEqual(["day", "hour", "week"]);
  });

  it("maps a list-valued dimension to a multiselect, preselecting the baked list", () => {
    const spec: FilterSpec = {
      name: "warehouses",
      label: "Warehouses",
      kind: "enum",
      control: "param",
      options: ["ams", "sfo"],
      multi: true,
      required: false,
      appliesTo: ["stock"],
      scope: "widget",
      value: ["ams", "sfo"],
    };
    expect(filterField(spec)).toMatchObject({ kind: "multiselect", default: "ams,sfo" });
  });

  it("maps the non-enum kinds to their native controls", () => {
    const of = (kind: FilterSpec["kind"]): FormField =>
      filterField({
        name: "x",
        label: "X",
        kind,
        control: "param",
        required: false,
        appliesTo: ["a"],
        scope: "widget",
      });
    expect(of("number").kind).toBe("number");
    expect(of("boolean").kind).toBe("checkbox");
    expect(of("date").kind).toBe("date");
    expect(of("text").kind).toBe("text");
  });

  it("surfaces the schema's description as the field's placeholder", () => {
    expect(filterField(specOf("category")).placeholder).toBe("optional product category filter");
  });

  it("renders only the param filters — the window is its own picker", () => {
    const names = filterFields(catalogue.dashboard).map((f) => f.name);
    expect(names).not.toContain("timeRange");
    expect(paramFilters(catalogue.dashboard).map((f) => f.name)).toEqual(["region"]);
    expect(timeRangeFilter(catalogue.dashboard)?.name).toBe("timeRange");
  });
});

describe("filterParams", () => {
  const spec = (name: string, kind: FilterSpec["kind"], multi = false): FilterSpec => ({
    name,
    label: name,
    kind,
    control: "param",
    ...(multi && { multi: true }),
    required: false,
    appliesTo: ["a"],
    scope: "widget",
  });
  const SPECS = [
    spec("region", "enum"),
    spec("skus", "enum", true),
    spec("limit", "number"),
    spec("low_stock_only", "boolean"),
    { ...spec("timeRange", "daterange"), control: "timeRange" as const },
  ];

  it("drops a blank selection so the widget keeps what generation baked", () => {
    expect(filterParams(SPECS, { region: "", skus: [], limit: "" })).toEqual({});
  });

  it("keeps a false checkbox — unchecking a baked `true` is a real change", () => {
    expect(filterParams(SPECS, { low_stock_only: false })).toEqual({ low_stock_only: false });
  });

  it("sends a numeric dimension as a number, not as the typed string", () => {
    expect(filterParams(SPECS, { limit: "25" })).toEqual({ limit: 25 });
  });

  it("drops an unparseable number rather than sending NaN to a tool", () => {
    expect(filterParams(SPECS, { limit: "twenty" })).toEqual({});
  });

  it("passes a multi-select through as a list of strings", () => {
    expect(filterParams(SPECS, { skus: ["a", "b"] })).toEqual({ skus: ["a", "b"] });
  });

  it("never emits the window as a param — hydration takes it as a time range", () => {
    expect(filterParams(SPECS, { timeRange: "7d", region: "EMEA" })).toEqual({ region: "EMEA" });
  });

  it("ignores a value for a dimension the catalogue never captured", () => {
    expect(filterParams(SPECS, { not_a_filter: "x" })).toEqual({});
  });

  it("splits an open list typed as text back into the list the tool takes", () => {
    // `skus` is an array with no enum — no domain to pick from, so it is typed.
    const skus: FilterSpec = { ...spec("skus", "text"), multi: true };
    expect(filterField(skus).kind).toBe("text");
    expect(filterParams([skus], { skus: "SKU-1, SKU-2 ,, SKU-3" })).toEqual({
      skus: ["SKU-1", "SKU-2", "SKU-3"],
    });
    expect(filterParams([skus], { skus: " , " })).toEqual({});
  });
});
