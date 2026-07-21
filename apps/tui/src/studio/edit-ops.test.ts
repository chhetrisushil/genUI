import { describe, expect, it } from "vitest";
import type { UIComponent } from "@genui/shared";
import { cyclePriorityOp, moveOp, resizeOp } from "./edit-ops.js";
import { cyclePreset } from "./timerange.js";

const c: UIComponent = {
  id: "c1",
  type: "metric_card",
  position: { x: 4, y: 2, w: 4, h: 2 },
  priority: "P1",
};

describe("moveOp", () => {
  it("moves within the field", () => {
    expect(moveOp(c, "left")).toMatchObject({ op: "move", x: 3, y: 2 });
    expect(moveOp(c, "up")).toMatchObject({ op: "move", x: 4, y: 1 });
  });
  it("clamps to the 12-col field and y>=0", () => {
    const left = { ...c, position: { ...c.position, x: 0 } };
    expect(moveOp(left, "left")).toMatchObject({ x: 0 });
    const right = { ...c, position: { ...c.position, x: 8, w: 4 } }; // 12-w = 8
    expect(moveOp(right, "right")).toMatchObject({ x: 8 });
    const top = { ...c, position: { ...c.position, y: 0 } };
    expect(moveOp(top, "up")).toMatchObject({ y: 0 });
  });
});

describe("resizeOp", () => {
  it("resizes and clamps to a min of 2", () => {
    expect(resizeOp(c, "right")).toMatchObject({ op: "resize", w: 5 });
    const small = { ...c, position: { ...c.position, w: 2 } };
    expect(resizeOp(small, "left")).toMatchObject({ w: 2 }); // clamp min
  });
  it("clamps width to the remaining columns", () => {
    const wide = { ...c, position: { x: 6, y: 0, w: 6, h: 2 } }; // 12-x = 6
    expect(resizeOp(wide, "right")).toMatchObject({ w: 6 });
  });
});

describe("cyclePriorityOp", () => {
  it("cycles P0→P1→P2→P0", () => {
    expect(cyclePriorityOp({ ...c, priority: "P0" })).toMatchObject({ priority: "P1" });
    expect(cyclePriorityOp({ ...c, priority: "P1" })).toMatchObject({ priority: "P2" });
    expect(cyclePriorityOp({ ...c, priority: "P2" })).toMatchObject({ priority: "P0" });
  });
});

describe("cyclePreset", () => {
  it("advances presets and wraps", () => {
    expect(cyclePreset(undefined)).toEqual({ preset: "24h" });
    expect(cyclePreset({ preset: "24h" })).toEqual({ preset: "7d" });
    expect(cyclePreset({ preset: "12m" })).toEqual({ preset: "24h" });
  });
  it("snaps a custom range to the first preset", () => {
    expect(cyclePreset({ from: "2024-01-01", to: "2024-02-01" })).toEqual({ preset: "24h" });
  });
});
