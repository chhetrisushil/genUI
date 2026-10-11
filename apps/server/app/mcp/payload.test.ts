import type { CanonicalDataShape, LayoutNode } from "@genui/shared";
import type { Blueprint, Widget } from "@loom/blueprint-runtime";
import { describe, expect, it } from "vitest";
import { describePayload, widgetsFromBlueprint, widgetsFromBlueprintLayout } from "./payload";

const METRIC: CanonicalDataShape = {
  type: "metric",
  value: 10_700_000,
  unit: "USD",
  deltaPct: 4.2,
};
const BARS: CanonicalDataShape = {
  type: "bars",
  bars: [
    { label: "EMEA", value: 12 },
    { label: "AMER", value: 8 },
  ],
};

const widget = (
  id: string,
  type: string,
  extra: Partial<Widget> & { handle?: string } = {}
): Widget => {
  const { handle, ...rest } = extra;
  return {
    _tag: "Widget",
    id,
    kind: type,
    props: {},
    source: { type, version: "1.0.0" },
    ...(handle !== undefined && {
      binding: { projectionId: "loom-ui.hydration", path: `values.${handle}` },
    }),
    ...rest,
  };
};

/** The compiled Blueprint a viewer is served for a studio dashboard (cells out of reading order on purpose). */
function studioBlueprint(): Blueprint {
  return {
    _tag: "Blueprint",
    irVersion: "2.4.0",
    id: "bp_1@sha256:x",
    title: "Sales",
    layout: {
      type: "grid",
      id: "root",
      columns: 12,
      children: [
        {
          span: 8,
          row: 5,
          column: 1,
          node: widget("c_bars", "bar_chart", { title: "By region", handle: "OPQ_2" }),
        },
        {
          span: 4,
          row: 1,
          column: 1,
          node: widget("c_metric", "metric_card", { title: "Revenue", handle: "OPQ_1" }),
        },
        {
          span: 8,
          row: 1,
          column: 5,
          node: widget("c_note", "note", { props: { text: "Q3 wrap-up" } }),
        },
        { span: 12, row: 3, column: 1, node: widget("c_controls", "controls") },
        {
          span: 4,
          row: 5,
          column: 9,
          node: widget("c_orphan", "data_table", { title: "Orders", handle: "OPQ_MISSING" }),
        },
      ],
    },
    projections: ["loom-ui.hydration"],
    projectionVersions: { "loom-ui.hydration": "1.1.0" },
  } as Blueprint;
}

describe("widgetsFromBlueprint", () => {
  const widgets = widgetsFromBlueprint(studioBlueprint(), { OPQ_1: METRIC, OPQ_2: BARS });

  it("orders widgets top-to-bottom, then left-to-right", () => {
    expect(widgets.map((w) => w.id)).toEqual([
      "c_metric",
      "c_note",
      "c_controls",
      "c_bars",
      "c_orphan",
    ]);
  });

  it("binds hydrated data by the binding's handle and drops the handle itself", () => {
    const metric = widgets.find((w) => w.id === "c_metric");
    expect(metric?.data).toEqual(METRIC);
    expect(metric?.span).toBe(4);
    expect(JSON.stringify(widgets)).not.toContain("OPQ_1");
  });

  it("carries static prose as text, not data", () => {
    const note = widgets.find((w) => w.id === "c_note");
    expect(note?.text).toBe("Q3 wrap-up");
    expect(note?.data).toBeUndefined();
  });

  it("distinguishes an unrunnable widget from one whose data is missing", () => {
    expect(widgets.find((w) => w.id === "c_controls")?.unavailable).toMatch(/interactive/);
    expect(widgets.find((w) => w.id === "c_orphan")?.unavailable).toBe("no data returned");
  });

  it("reads views as sections: a second view's cells come after the first", () => {
    const bp = studioBlueprint();
    bp.layout = {
      type: "grid",
      id: "root",
      columns: 12,
      children: [
        {
          span: 12,
          node: {
            type: "grid",
            id: "view:b",
            columns: 12,
            children: [{ span: 12, row: 1, node: widget("b1", "note", { props: { text: "b" } }) }],
          },
        },
        {
          span: 12,
          node: {
            type: "flex",
            id: "view:c",
            direction: "column",
            children: [widget("c1", "note", { props: { text: "c" } })],
          },
        },
      ],
    };
    expect(widgetsFromBlueprint(bp, {}).map((w) => [w.id, w.span])).toEqual([
      ["b1", 12],
      ["c1", 12],
    ]);
  });
});

function blueprintLayout(): LayoutNode {
  return {
    id: "root",
    order: "m",
    kind: "container",
    direction: "column",
    span: 12,
    children: [
      {
        id: "w_bars",
        order: "n",
        kind: "widget",
        span: 6,
        component: { name: "bar_chart", version: "1.0.0" },
        props: { title: "By region" },
        binding: { opaqueHandle: "OPQ_2", priority: "P1" },
      },
      {
        id: "row",
        order: "b",
        kind: "container",
        direction: "row",
        span: 12,
        children: [
          {
            id: "w_metric",
            order: "c",
            kind: "widget",
            span: 3,
            component: { name: "metric_card", version: "1.0.0" },
            props: { title: "Revenue" },
            binding: { opaqueHandle: "OPQ_1", priority: "P0" },
          },
          {
            id: "w_unbound",
            order: "a",
            kind: "widget",
            span: 3,
            component: { name: "metric_card", version: "1.0.0" },
            props: {},
          },
        ],
      },
    ],
  };
}

describe("widgetsFromBlueprintLayout", () => {
  const widgets = widgetsFromBlueprintLayout(blueprintLayout(), { OPQ_1: METRIC, OPQ_2: BARS });

  it("flattens containers in fractional sibling order", () => {
    expect(widgets.map((w) => w.id)).toEqual(["w_unbound", "w_metric", "w_bars"]);
  });

  it("keeps each widget's span and binds its data", () => {
    expect(widgets.find((w) => w.id === "w_metric")).toMatchObject({ span: 3, data: METRIC });
    expect(widgets.find((w) => w.id === "w_bars")).toMatchObject({ span: 6, data: BARS });
  });

  it("says so when a widget was never bound to a source", () => {
    expect(widgets.find((w) => w.id === "w_unbound")?.unavailable).toBe("no data source bound");
  });
});

describe("describePayload", () => {
  it("tells the model what the invisible iframe drew", () => {
    const text = describePayload({
      kind: "genui.dashboard",
      token: "tok",
      source: "studio",
      title: "Sales",
      version: "ckpt_1",
      fetchedAt: "2026-08-08T00:00:00.000Z",
      locale: "en",
      strings: {
        refresh: "Refresh",
        untitled: "genUI dashboard",
        empty: "This dashboard has no widgets.",
        refreshFailed: "Could not refresh — the dashboard's data source did not respond.",
        meta: "2 widgets",
      },
      widgets: widgetsFromBlueprint(studioBlueprint(), { OPQ_1: METRIC, OPQ_2: BARS }),
    });
    expect(text).toContain('"Sales"');
    expect(text).toContain("10700000 USD (+4.2%)");
    expect(text).toContain("EMEA 12");
  });
});
