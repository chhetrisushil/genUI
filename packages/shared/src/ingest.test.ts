import { describe, expect, it } from "vitest";
import { Blueprint, findNode, walk } from "./blueprint.js";
import {
  IngestIRSchema,
  figmaToIR,
  heuristicTextToIR,
  inferComponent,
  irToBlueprint,
} from "./ingest.js";

describe("inferComponent", () => {
  it("maps labels to the right built-in component", () => {
    expect(inferComponent("Revenue over time")).toBe("timeseries_chart");
    expect(inferComponent("Sales by region")).toBe("bar_chart");
    expect(inferComponent("Recent orders table")).toBe("data_table");
    expect(inferComponent("System status")).toBe("status_card");
    expect(inferComponent("Total revenue")).toBe("metric_card");
    expect(inferComponent("Mystery widget")).toBe("metric_card");
  });
});

describe("figmaToIR", () => {
  const figma = {
    name: "Sales Dashboard",
    document: {
      name: "Page 1",
      type: "CANVAS",
      children: [
        {
          name: "Dashboard",
          type: "FRAME",
          layoutMode: "VERTICAL",
          absoluteBoundingBox: { width: 1200, height: 800 },
          children: [
            {
              name: "KPI Row",
              type: "FRAME",
              layoutMode: "HORIZONTAL",
              absoluteBoundingBox: { width: 1200, height: 120 },
              children: [
                {
                  name: "Total Revenue",
                  type: "FRAME",
                  absoluteBoundingBox: { width: 600, height: 120 },
                  children: [{ name: "label", type: "TEXT", characters: "Total Revenue" }],
                },
                {
                  name: "Orders count",
                  type: "FRAME",
                  absoluteBoundingBox: { width: 600, height: 120 },
                  children: [],
                },
              ],
            },
            {
              name: "Revenue Trend chart",
              type: "FRAME",
              absoluteBoundingBox: { width: 1200, height: 400 },
              children: [{ name: "x", type: "RECTANGLE" }],
            },
          ],
        },
      ],
    },
  };

  it("maps auto-layout frames to containers and named widgets to slots", () => {
    const ir = figmaToIR(figma);
    expect(IngestIRSchema.safeParse(ir).success).toBe(true);
    expect(ir.title).toBe("Sales Dashboard");
    expect(ir.root.kind).toBe("container");
    // Root frame is VERTICAL → column.
    if (ir.root.kind !== "container") throw new Error("root not container");
    expect(ir.root.direction).toBe("column");
    // KPI Row is HORIZONTAL → row with two slots.
    const kpiRow = ir.root.children[0];
    expect(kpiRow.kind).toBe("container");
    if (kpiRow.kind !== "container") throw new Error();
    expect(kpiRow.direction).toBe("row");
    expect(kpiRow.children.every((c) => c.kind === "slot")).toBe(true);
    // "Revenue Trend chart" is a named widget → slot even though it has a child.
    const trend = ir.root.children[1];
    expect(trend.kind).toBe("slot");
    if (trend.kind !== "slot") throw new Error();
    expect(trend.component).toBe("timeseries_chart");
  });

  it("accepts a bare node and a nodes-response envelope", () => {
    expect(figmaToIR({ name: "solo", type: "TEXT", characters: "A metric" }).root.kind).toBe(
      "container"
    );
    expect(
      figmaToIR({
        nodes: {
          "1:2": {
            document: { name: "F", type: "FRAME", children: [{ name: "chart", type: "FRAME" }] },
          },
        },
      }).root.kind
    ).toBe("container");
  });
});

describe("heuristicTextToIR", () => {
  it("turns headings + bullets into sections of slots", () => {
    const prd =
      "# Sales Report\n## Revenue\n- Total revenue\n- Revenue over time\n## Operations\n- Recent orders table\n- System status";
    const ir = heuristicTextToIR(prd, "Untitled");
    expect(IngestIRSchema.safeParse(ir).success).toBe(true);
    if (ir.root.kind !== "container") throw new Error();
    // Two sections (Revenue, Operations); the H1 becomes the title.
    expect(ir.root.children.length).toBeGreaterThanOrEqual(2);
    const slots: string[] = [];
    for (const section of ir.root.children)
      if (section.kind === "container")
        for (const s of section.children) if (s.kind === "slot") slots.push(s.label);
    expect(slots).toContain("Total revenue");
    expect(slots).toContain("Recent orders table");
  });

  it("always produces at least one slot", () => {
    const ir = heuristicTextToIR("", "Fallback");
    const any: string[] = [];
    for (const s of ir.root.kind === "container" ? ir.root.children : [])
      if (s.kind === "container")
        for (const c of s.children) if (c.kind === "slot") any.push(c.label);
    expect(any.length).toBeGreaterThan(0);
  });
});

describe("irToBlueprint", () => {
  const ir = figmaToIR({
    name: "D",
    document: {
      name: "root",
      type: "FRAME",
      layoutMode: "VERTICAL",
      children: [
        { name: "Revenue Trend", type: "FRAME" },
        { name: "Orders", type: "FRAME" },
      ],
    },
  });

  it("produces a valid, UNBOUND blueprint with a container root and stable ids", () => {
    const bp = irToBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const full = { ...bp, versionHash: "" };
    expect(Blueprint.safeParse(full).success).toBe(true);
    expect(bp.layout.id).toBe("root");
    expect(bp.layout.kind).toBe("container");
    // Widgets are unbound; providers empty.
    let widgets = 0;
    let bound = 0;
    walk(bp.layout, (n) => {
      if (n.kind === "widget") {
        widgets++;
        if (n.binding) bound++;
      }
    });
    expect(widgets).toBe(2);
    expect(bound).toBe(0);
    expect(Object.keys(bp.providers)).toHaveLength(0);
    // Vocabulary floor lists the components used.
    expect(bp.vocabularyFloor.components.map((c) => c.name)).toContain("timeseries_chart");
  });

  it("is deterministic — same IR yields identical ids/orders", () => {
    const a = irToBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const b = irToBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(JSON.stringify(a.layout)).toBe(JSON.stringify(b.layout));
    // Sibling widgets carry ascending order keys.
    const orders: string[] = [];
    walk(a.layout, (n, parent) => {
      if (parent && parent.id === "root") orders.push(n.order);
    });
    expect([...orders]).toEqual([...orders].sort());
  });

  it("keeps findNode working on generated ids", () => {
    const bp = irToBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(findNode(bp.layout, "root")).toBeDefined();
  });
});
