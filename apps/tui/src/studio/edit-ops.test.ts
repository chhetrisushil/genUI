import type { Widget } from "@loomwork/blueprint-runtime";
import { describe, expect, it } from "vitest";
import type { Cell } from "./cells.js";
import { cyclePriorityEdit, moveEdit, removeEdit, resizeEdit } from "./edit-ops.js";
import { cyclePreset } from "./timerange.js";

const widget: Widget = { _tag: "Widget", id: "c1", kind: "Kpi", props: {} };
const c: Cell = {
  id: "c1",
  widget,
  x: 4,
  y: 2,
  w: 4,
  h: 2,
  handle: "H1",
  priority: "P1",
  placeable: true,
};

describe("moveEdit", () => {
  it("is a setPlacement in 1-based grid lines", () => {
    expect(moveEdit(c, "left")?.ops).toEqual([
      { type: "setPlacement", nodeId: "c1", column: 4, row: 3 },
    ]);
    expect(moveEdit(c, "up")?.ops).toEqual([
      { type: "setPlacement", nodeId: "c1", column: 5, row: 2 },
    ]);
  });
  it("clamps to the 12-col field and the first row", () => {
    expect(moveEdit({ ...c, x: 0 }, "left")?.ops[0]).toMatchObject({ column: 1 });
    expect(moveEdit({ ...c, x: 8 }, "right")?.ops[0]).toMatchObject({ column: 9 }); // 12-w = 8
    expect(moveEdit({ ...c, y: 0 }, "up")?.ops[0]).toMatchObject({ row: 1 });
  });
  it("sends nothing for a cell in a flex or stack container", () => {
    expect(moveEdit({ ...c, placeable: false }, "left")).toBeUndefined();
    expect(resizeEdit({ ...c, placeable: false }, "left")).toBeUndefined();
  });
});

describe("resizeEdit", () => {
  it("resizes and clamps to a min of 2, pinning the position", () => {
    expect(resizeEdit(c, "right")?.ops).toEqual([
      { type: "setPlacement", nodeId: "c1", column: 5, row: 3, span: 5, rowSpan: 2 },
    ]);
    expect(resizeEdit({ ...c, w: 2 }, "left")?.ops[0]).toMatchObject({ span: 2 });
    expect(resizeEdit({ ...c, x: 10, w: 2 }, "right")?.ops[0]).toMatchObject({ span: 2 }); // 12-x
  });
});

describe("removeEdit / cyclePriorityEdit", () => {
  it("removes the node", () => {
    expect(removeEdit(c).ops).toEqual([{ type: "removeNode", nodeId: "c1" }]);
  });
  it("cycles P0→P1→P2→P0 through bindProvider on the cell's handle", () => {
    expect(cyclePriorityEdit(c)?.ops[0]).toEqual({
      type: "bindProvider",
      nodeId: "c1",
      handle: "H1",
      priority: "P2",
    });
    expect(cyclePriorityEdit({ ...c, priority: "P2" })?.ops[0]).toMatchObject({ priority: "P0" });
    expect(cyclePriorityEdit({ ...c, priority: "P0" })?.ops[0]).toMatchObject({ priority: "P1" });
  });
  it("does nothing for a widget with no handle", () => {
    const { handle: _h, ...bare } = c;
    expect(cyclePriorityEdit(bare)).toBeUndefined();
  });
});

describe("cyclePreset", () => {
  it("steps through the presets and wraps", () => {
    expect(cyclePreset({ preset: "24h" })).toEqual({ preset: "7d" });
    expect(cyclePreset({ preset: "12m" })).toEqual({ preset: "24h" });
    expect(cyclePreset(undefined)).toEqual({ preset: "24h" });
  });
});
