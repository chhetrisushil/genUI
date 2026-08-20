import type { CanonicalDataShape, LayoutNode, PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { describePayload, widgetsFromBlueprintLayout, widgetsFromPublicLayout } from "./payload";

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

function studioLayout(): PublicLayoutSchema {
  return {
    blueprintId: "bp_1",
    title: "Sales",
    components: [
      // Deliberately out of reading order — the projection must sort.
      {
        id: "c_bars",
        type: "bar_chart",
        title: "By region",
        position: { x: 0, y: 4, w: 8, h: 4 },
        opaqueHandle: "OPQ_2",
        priority: "P1",
      },
      {
        id: "c_metric",
        type: "metric_card",
        title: "Revenue",
        position: { x: 0, y: 0, w: 4, h: 2 },
        opaqueHandle: "OPQ_1",
        priority: "P0",
      },
      {
        id: "c_note",
        type: "note",
        position: { x: 4, y: 0, w: 8, h: 2 },
        priority: "P2",
        config: { text: "Q3 wrap-up" },
      },
      {
        id: "c_controls",
        type: "controls",
        position: { x: 0, y: 2, w: 12, h: 1 },
        priority: "P2",
        config: { controls: { fields: [] } },
      },
      {
        id: "c_orphan",
        type: "data_table",
        title: "Orders",
        position: { x: 8, y: 4, w: 4, h: 4 },
        opaqueHandle: "OPQ_MISSING",
        priority: "P1",
      },
    ],
  };
}

describe("widgetsFromPublicLayout", () => {
  const widgets = widgetsFromPublicLayout(studioLayout(), { OPQ_1: METRIC, OPQ_2: BARS });

  it("orders widgets top-to-bottom, then left-to-right", () => {
    expect(widgets.map((w) => w.id)).toEqual([
      "c_metric",
      "c_note",
      "c_controls",
      "c_bars",
      "c_orphan",
    ]);
  });

  it("binds hydrated data by opaque handle and drops the handle itself", () => {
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
      widgets: widgetsFromPublicLayout(studioLayout(), { OPQ_1: METRIC, OPQ_2: BARS }),
    });
    expect(text).toContain('"Sales"');
    expect(text).toContain("10700000 USD (+4.2%)");
    expect(text).toContain("EMEA 12");
  });
});
