import type { Blueprint, Widget } from "@loom/blueprint-runtime";
import { describe, expect, it } from "vitest";
import { cellsOf, groupCells } from "./cells.js";

const w = (id: string, handle?: string, kind = "Kpi"): Widget => ({
  _tag: "Widget",
  id,
  kind,
  title: id,
  props: {},
  ...(handle !== undefined && { binding: { projectionId: "hydration", path: `values.${handle}` } }),
});

const blueprint: Blueprint = {
  _tag: "Blueprint",
  id: "bp",
  title: "Ops",
  projections: [],
  layout: {
    type: "grid",
    columns: 12,
    children: [
      {
        span: 12,
        node: {
          type: "grid",
          id: "view:main",
          columns: 12,
          title: "Overview",
          children: [
            { column: 1, row: 1, span: 4, rowSpan: 2, node: w("a", "H_A") },
            { column: 5, row: 1, span: 8, node: w("b", "H_B") },
            { column: 1, row: 3, span: 6, rowSpan: 3, node: w("c", "H_C") },
          ],
        },
      },
      {
        span: 12,
        node: {
          type: "flex",
          id: "view:wiz",
          direction: "column",
          title: "Onboarding",
          role: "wizard",
          children: [w("s1", undefined, "Note"), w("s2", "H_S2"), w("s3", undefined, "Note")],
        },
      },
    ],
  },
};

const inventory = {
  experienceId: "bp",
  versionHash: "v1",
  handles: [
    { handle: "H_A", priority: "P0" as const, params: [], revision: "1" },
    { handle: "H_C", priority: "P2" as const, params: [], revision: "1" },
  ],
};

describe("cellsOf", () => {
  const cells = cellsOf(blueprint, inventory);
  const byId = (id: string) => cells.find((c) => c.id === id);

  it("reads a grid view's placement as 0-based x/y with span and rowSpan", () => {
    expect(byId("a")).toMatchObject({ x: 0, y: 0, w: 4, h: 2, viewId: "view:main" });
    expect(byId("b")).toMatchObject({ x: 4, y: 0, w: 8, h: 2 }); // rowSpan defaults to 2
    expect(byId("c")).toMatchObject({ x: 0, y: 2, w: 6, h: 3 });
  });

  it("gives a titled container its heading", () => {
    expect(byId("a")?.viewTitle).toBe("Overview");
    expect(byId("s1")?.viewTitle).toBe("Onboarding");
  });

  it("lists a wizard column's three steps in order at x = 0, w = 12", () => {
    const steps = cells.filter((c) => c.viewId === "view:wiz");
    expect(steps.map((c) => c.id)).toEqual(["s1", "s2", "s3"]);
    expect(steps.map((c) => [c.x, c.w])).toEqual([
      [0, 12],
      [0, 12],
      [0, 12],
    ]);
    const ys = steps.map((c) => c.y);
    expect(ys).toEqual([...ys].sort((p, q) => p - q));
    expect(new Set(ys).size).toBe(3);
    expect(steps.every((c) => !c.placeable)).toBe(true);
    expect(byId("a")?.placeable).toBe(true);
  });

  it("carries the handle, and the inventory's priority (P1 when absent)", () => {
    expect(byId("a")).toMatchObject({ handle: "H_A", priority: "P0" });
    expect(byId("c")).toMatchObject({ handle: "H_C", priority: "P2" });
    expect(byId("b")).toMatchObject({ handle: "H_B", priority: "P1" });
    expect(byId("s1")?.handle).toBeUndefined();
  });

  it("places flow cells (no row) in lines below the placed ones", () => {
    const flow: Blueprint = {
      ...blueprint,
      layout: {
        type: "grid",
        columns: 12,
        children: [
          { span: 6, node: w("f1") },
          { span: 6, node: w("f2") },
          { span: 6, node: w("f3") },
        ],
      },
    };
    const c = cellsOf(flow);
    expect(c.map((x) => [x.id, x.x, x.y])).toEqual([
      ["f1", 0, 0],
      ["f2", 6, 0],
      ["f3", 0, 2],
    ]);
  });
});

describe("groupCells", () => {
  it("splits cells by view in order of first appearance", () => {
    const groups = groupCells(cellsOf(blueprint, inventory));
    expect(groups.map((g) => g.viewId)).toEqual(["view:main", "view:wiz"]);
    expect(groups[1]?.cells).toHaveLength(3);
  });
});
