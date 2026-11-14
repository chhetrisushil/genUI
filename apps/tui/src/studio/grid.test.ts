import type { Widget } from "@loomwork/blueprint-runtime";
import { describe, expect, it } from "vitest";
import type { Cell } from "./cells.js";
import {
  computeBands,
  computeRects,
  gridMetrics,
  hitTest,
  nextFocus,
  spanWidth,
  widgetRows,
} from "./grid.js";

function comp(id: string, x: number, y: number, w = 4, h = 2): Cell {
  const widget: Widget = { _tag: "Widget", id, kind: "Kpi", props: {} };
  return { id, widget, x, y, w, h, priority: "P1", placeable: true };
}

describe("computeBands", () => {
  it("groups a clean row of three into one band, ordered by x", () => {
    const bands = computeBands([comp("c", 8, 0), comp("a", 0, 0), comp("b", 4, 0)]);
    expect(bands).toHaveLength(1);
    expect(bands[0]!.map((c) => c.id)).toEqual(["a", "b", "c"]);
  });

  it("starts a new band at a clean horizontal cut", () => {
    const bands = computeBands([
      comp("a", 0, 0),
      comp("b", 6, 0),
      comp("c", 0, 2),
      comp("d", 6, 2),
    ]);
    expect(bands).toHaveLength(2);
    expect(bands[0]!.map((c) => c.id)).toEqual(["a", "b"]);
    expect(bands[1]!.map((c) => c.id)).toEqual(["c", "d"]);
  });

  it("keeps vertically-overlapping widgets in the same band", () => {
    // a is tall (h=4) spanning rows 0-3; b sits at y=2, overlapping a.
    const bands = computeBands([comp("a", 0, 0, 4, 4), comp("b", 4, 2, 4, 2)]);
    expect(bands).toHaveLength(1);
  });
});

describe("gridMetrics + spanWidth", () => {
  it("falls back to single column on a narrow terminal", () => {
    expect(gridMetrics(40).singleColumn).toBe(true);
    expect(gridMetrics(120).singleColumn).toBe(false);
  });

  it("scales span width with column count", () => {
    const m = gridMetrics(120);
    expect(spanWidth(6, m)).toBeGreaterThan(spanWidth(3, m));
    // full-width span never exceeds the usable field
    expect(spanWidth(12, m)).toBeLessThanOrEqual(120);
  });
});

describe("nextFocus", () => {
  const bands = computeBands([
    comp("a", 0, 0),
    comp("b", 4, 0),
    comp("c", 8, 0),
    comp("d", 0, 2),
    comp("e", 6, 2, 6, 2),
  ]);

  it("seeds focus at the first widget when none is set", () => {
    expect(nextFocus(bands, null, "right")).toBe("a");
  });

  it("moves within a band and clamps at the edges", () => {
    expect(nextFocus(bands, "a", "right")).toBe("b");
    expect(nextFocus(bands, "c", "right")).toBe("c"); // clamp at right edge
    expect(nextFocus(bands, "a", "left")).toBe("a"); // clamp at left edge
  });

  it("moves down to the nearest x-center widget in the next band", () => {
    // 'a' center x=2 → nearest in band 2 is 'd' (center 2) over 'e' (center 9)
    expect(nextFocus(bands, "a", "down")).toBe("d");
    // 'c' center x=10 → nearest is 'e'
    expect(nextFocus(bands, "c", "down")).toBe("e");
  });

  it("walks the flattened reading order with next/prev", () => {
    expect(nextFocus(bands, "c", "next")).toBe("d");
    expect(nextFocus(bands, "d", "prev")).toBe("c");
  });
});

describe("computeRects + hitTest (mouse mapping)", () => {
  const comps = [comp("a", 0, 0, 8, 4), comp("b", 8, 0, 4, 2), comp("c", 0, 4, 6, 4)];
  const m = gridMetrics(120);
  const rects = computeRects(comps, m);

  it("gives every widget a rectangle", () => {
    expect(rects.size).toBe(3);
    expect(rects.get("a")!.h).toBe(widgetRows(comps[0]!));
  });

  it("stacks the second band below the first (non-overlapping y)", () => {
    const a = rects.get("a")!;
    const c = rects.get("c")!;
    expect(c.y).toBeGreaterThanOrEqual(a.y + a.h);
  });

  it("hit-tests a point to the widget under it", () => {
    const a = rects.get("a")!;
    expect(hitTest(rects, a.x + 1, a.y + 1)).toBe("a");
    const b = rects.get("b")!;
    expect(hitTest(rects, b.x + 1, b.y + 1)).toBe("b");
    expect(hitTest(rects, 9999, 9999)).toBeNull();
  });
});
