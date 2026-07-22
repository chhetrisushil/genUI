import { describe, expect, it } from "vitest";
import { bar, barsMax, cellText, fitColumns, fmtNum, pad, sparkline } from "./shape-format.js";

describe("fmtNum", () => {
  it("formats magnitudes compactly", () => {
    expect(fmtNum(950)).toBe("950");
    expect(fmtNum(1500)).toBe("1.5k");
    expect(fmtNum(2_300_000)).toBe("2.3M");
    expect(fmtNum(4_100_000_000)).toBe("4.1B");
    expect(fmtNum(Math.PI)).toBe("3.14");
  });
});

describe("sparkline", () => {
  it("maps min→low tick and max→high tick", () => {
    const s = sparkline([1, 2, 3, 4]);
    expect(s).toHaveLength(4);
    expect(s[0]).toBe("▁");
    expect(s[3]).toBe("█");
  });
  it("handles empty and flat series", () => {
    expect(sparkline([])).toBe("—");
    expect(sparkline([5, 5, 5])).toBe("▁▁▁");
  });
});

describe("bar", () => {
  it("fills proportionally to max over width", () => {
    expect(bar(5, 10, 10)).toBe("█████·····");
    expect(bar(0, 10, 4)).toBe("····");
    expect(bar(10, 10, 4)).toBe("████");
  });
  it("computes a safe max", () => {
    expect(barsMax([])).toBe(1);
    expect(barsMax([3, -7, 2])).toBe(7);
  });
});

describe("pad", () => {
  it("pads and truncates to an exact width", () => {
    expect(pad("hi", 5)).toBe("hi   ");
    expect(pad("hello world", 5)).toBe("hello");
    expect(pad("x", 0)).toBe("");
  });
});

describe("fitColumns", () => {
  it("returns natural widths when they fit", () => {
    const w = fitColumns(["a", "bb"], [["x", "yyy"]], 80);
    expect(w).toEqual([3, 3]); // min width 3
  });
  it("scales down and stays within budget when they do not fit", () => {
    const cols = ["region", "revenue", "units"];
    const rows = [["North America", 1234567, 42]];
    const widths = fitColumns(cols, rows, 20);
    const sep = 3 * (cols.length - 1);
    expect(widths.reduce((a, b) => a + b, 0) + sep).toBeLessThanOrEqual(20);
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(3);
  });
});

describe("cellText", () => {
  it("renders null as an em dash", () => {
    expect(cellText(null)).toBe("—");
    expect(cellText(42)).toBe("42");
    expect(cellText("ok")).toBe("ok");
  });
});
