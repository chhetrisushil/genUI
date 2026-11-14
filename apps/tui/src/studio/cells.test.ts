import type { Blueprint, Widget } from "@loomwork/blueprint-runtime";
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

// The web lays these out with CSS grid: row-major, first fit from the top, sparse packing.
describe("cellsOf — flow cells follow CSS grid auto-placement", () => {
  const grid = (
    children: Extract<Blueprint["layout"], { type: "grid" }>["children"]
  ): Blueprint => ({
    ...blueprint,
    layout: { type: "grid", columns: 12, children },
  });
  const at = (b: Blueprint) => cellsOf(b).map((x) => [x.id, x.x, x.y] as const);

  it("fills the gap above an explicit row instead of stacking below everything", () => {
    const c = at(
      grid([
        { column: 1, row: 3, span: 12, node: w("e") }, // y = 2..3, full width
        { span: 6, node: w("f1") },
        { span: 6, node: w("f2") },
        { span: 12, node: w("f3") }, // fits nowhere above e, so it lands below it
      ])
    );
    expect(c).toEqual([
      ["e", 0, 2],
      ["f1", 0, 0],
      ["f2", 6, 0],
      ["f3", 0, 4],
    ]);
  });

  it("an explicit cell running past column 12 never aliases into the next row", () => {
    // column 11 + span 4 reaches columns 11..14 (CSS adds implicit columns); with an occupancy
    // key of y*12+x its overflow used to land on the next row's first columns.
    const c = at(
      grid([
        { column: 11, row: 1, span: 4, node: w("wide") },
        { row: 3, span: 2, node: w("f") },
      ])
    );
    expect(c).toEqual([
      ["wide", 10, 0],
      ["f", 0, 2],
    ]);
  });

  it("packs a flow cell beside an explicit one in the same band", () => {
    const c = at(
      grid([
        { column: 5, row: 1, span: 8, node: w("e") },
        { span: 4, node: w("f1") },
      ])
    );
    expect(c).toEqual([
      ["e", 4, 0],
      ["f1", 0, 0],
    ]);
  });

  it("never overlaps: a flow cell with a column but no row moves down past what it hits", () => {
    const c = cellsOf(
      grid([
        { span: 6, node: w("f1") },
        { column: 1, span: 4, node: w("f2") }, // column 1 is left of the cursor
        { span: 3, node: w("f3") },
      ])
    );
    const box = (id: string) => c.find((x) => x.id === id) as (typeof c)[number];
    expect([box("f1").x, box("f1").y]).toEqual([0, 0]);
    expect([box("f2").x, box("f2").y]).toEqual([0, 2]);
    for (const a of c)
      for (const b of c) {
        if (a === b) continue;
        const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
        expect(apart, `${a.id} overlaps ${b.id}`).toBe(true);
      }
  });

  it("honours rowSpan when packing around a tall cell", () => {
    const c = at(
      grid([
        { column: 1, row: 1, span: 4, rowSpan: 4, node: w("tall") },
        { span: 4, node: w("f1") },
        { span: 4, node: w("f2") },
        { span: 4, node: w("f3") },
      ])
    );
    expect(c).toEqual([
      ["tall", 0, 0],
      ["f1", 4, 0],
      ["f2", 8, 0],
      ["f3", 4, 2],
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
