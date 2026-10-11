import { describe, expect, it } from "vitest";
import { projectValue } from "./projectValue.js";

describe("projectValue", () => {
  it("drops hidden table columns and hidden series; passes other values through", () => {
    const table = { type: "table", columns: ["SKU", "Region", "Qty"], rows: [["a", "EMEA", 1]] };
    expect(projectValue(table, { hiddenColumns: ["Region"] })).toEqual({
      type: "table",
      columns: ["SKU", "Qty"],
      rows: [["a", 1]],
    });
    const ts = {
      type: "timeseries",
      series: [
        { label: "Revenue", points: [] },
        { label: "Orders", points: [] },
      ],
    };
    expect(projectValue(ts, { hiddenSeries: ["Orders"] })).toEqual({
      type: "timeseries",
      series: [{ label: "Revenue", points: [] }],
    });
    const kpi = { type: "metric", value: 1 };
    expect(projectValue(kpi, { hiddenColumns: ["x"] })).toBe(kpi);
    expect(projectValue(undefined, {})).toBeUndefined();
  });
});
