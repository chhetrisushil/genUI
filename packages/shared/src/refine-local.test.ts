import { describe, expect, it } from "vitest";
import type { CanonicalDataShape } from "./data.js";
import { projectCanonicalData, trySubWidgetProjection } from "./refine-local.js";

const table: CanonicalDataShape = {
  type: "table",
  columns: ["Product", "Category", "Revenue", "Units"],
  rows: [
    ["Widget", "Tools", 100, 5],
    ["Gadget", "Toys", 200, 9],
  ],
};
const timeseries: CanonicalDataShape = {
  type: "timeseries",
  series: [
    { label: "Revenue", points: [] },
    { label: "Orders", points: [] },
  ],
};
const bars: CanonicalDataShape = {
  type: "bars",
  bars: [
    { label: "NA", value: 10 },
    { label: "EMEA", value: 7 },
  ],
};

describe("trySubWidgetProjection — table columns", () => {
  it("hides a named column", () => {
    expect(trySubWidgetProjection("remove the category column from the table", table, {})).toEqual({
      config: { hiddenColumns: ["Category"] },
      summary: 'Hid the "Category" column.',
    });
  });
  it("appends to already-hidden and restores", () => {
    expect(
      trySubWidgetProjection("hide the units column", table, { hiddenColumns: ["Category"] })
    ).toEqual({
      config: { hiddenColumns: ["Category", "Units"] },
      summary: 'Hid the "Units" column.',
    });
    expect(
      trySubWidgetProjection("show the category column", table, { hiddenColumns: ["Category"] })
    ).toEqual({ config: { hiddenColumns: [] }, summary: 'Restored the "Category" column.' });
  });
});

describe("trySubWidgetProjection — chart series", () => {
  it("hides a timeseries series", () => {
    expect(trySubWidgetProjection("hide the orders series", timeseries, {})).toEqual({
      config: { hiddenSeries: ["Orders"] },
      summary: 'Hid the "Orders" series.',
    });
  });
  it("hides a series named by 'line'", () => {
    expect(trySubWidgetProjection("remove the revenue line", timeseries, {})?.config).toEqual({
      hiddenSeries: ["Revenue"],
    });
  });
  it("hides a bar by label", () => {
    expect(trySubWidgetProjection("hide the emea bar", bars, {})).toEqual({
      config: { hiddenSeries: ["EMEA"] },
      summary: 'Hid the "EMEA" series.',
    });
  });
  it("restores a hidden series", () => {
    expect(
      trySubWidgetProjection("show the orders series", timeseries, { hiddenSeries: ["Orders"] })
    ).toEqual({ config: { hiddenSeries: [] }, summary: 'Restored the "Orders" series.' });
  });
});

describe("trySubWidgetProjection — conservative fallbacks (→ null → LLM)", () => {
  const cases: { instr: string; data?: CanonicalDataShape; config?: Record<string, unknown> }[] = [
    { instr: "remove the table" }, // whole-widget, no "column"
    { instr: "remove category" }, // no "column" noun (could be a re-aggregation)
    { instr: "remove the sales column" }, // no such column
    { instr: "hide the category and revenue columns" }, // two matches — ambiguous
    { instr: "group by category" }, // data change, no hide verb
    { instr: "make it bigger" }, // not a projection
    { instr: "remove the category column", config: { hiddenColumns: ["Category"] } }, // already hidden
    { instr: "hide the revenue series", data: table }, // "series" on a table → no match
  ];
  for (const { instr, data, config } of cases) {
    it(`→ null: "${instr}"`, () => {
      expect(trySubWidgetProjection(instr, data ?? table, config)).toBeNull();
    });
  }
});

describe("projectCanonicalData", () => {
  it("drops a hidden table column and its cells", () => {
    expect(projectCanonicalData(table, { hiddenColumns: ["Category"] })).toEqual({
      type: "table",
      columns: ["Product", "Revenue", "Units"],
      rows: [
        ["Widget", 100, 5],
        ["Gadget", 200, 9],
      ],
    });
  });
  it("drops a hidden timeseries series", () => {
    expect(projectCanonicalData(timeseries, { hiddenSeries: ["Orders"] })).toEqual({
      type: "timeseries",
      series: [{ label: "Revenue", points: [] }],
    });
  });
  it("drops a hidden bar", () => {
    expect(projectCanonicalData(bars, { hiddenSeries: ["NA"] })).toEqual({
      type: "bars",
      bars: [{ label: "EMEA", value: 7 }],
    });
  });
  it("passes through when nothing hidden / config absent / non-matching", () => {
    expect(projectCanonicalData(table, undefined)).toBe(table);
    expect(projectCanonicalData(table, { hiddenColumns: [] })).toBe(table);
    expect(projectCanonicalData(table, { hiddenColumns: ["Nope"] })).toBe(table);
    const metric: CanonicalDataShape = { type: "metric", value: 1 };
    expect(projectCanonicalData(metric, { hiddenSeries: ["x"] })).toBe(metric);
  });
});
