import { describe, expect, it } from "vitest";
import { sampleDataFor } from "./preview.js";

describe("sampleDataFor", () => {
  it("returns the right CanonicalDataShape per component type", () => {
    expect(sampleDataFor("metric_card", "Revenue").type).toBe("metric");
    expect(sampleDataFor("timeseries_chart", "Trend").type).toBe("timeseries");
    expect(sampleDataFor("bar_chart", "By region").type).toBe("bars");
    expect(sampleDataFor("data_table", "Orders").type).toBe("table");
    expect(sampleDataFor("status_card", "Health").type).toBe("status");
  });

  it("falls back to a metric for unknown component types", () => {
    expect(sampleDataFor("fancy_widget", "X").type).toBe("metric");
  });

  it("is deterministic — same (component,label) yields identical data", () => {
    expect(JSON.stringify(sampleDataFor("bar_chart", "Sales by region"))).toBe(
      JSON.stringify(sampleDataFor("bar_chart", "Sales by region"))
    );
  });

  it("varies across different labels", () => {
    const a = JSON.stringify(sampleDataFor("metric_card", "Revenue"));
    const b = JSON.stringify(sampleDataFor("metric_card", "Orders"));
    expect(a).not.toBe(b);
  });

  it("infers what the number MEANS from the label, not how it looked", () => {
    // Sample data used to carry a bare "$"/"%" glyph, which forced US
    // presentation on every reader. It now carries semantics, so a German
    // preview renders the same dollars with German grouping.
    const money = sampleDataFor("metric_card", "Total revenue");
    const pct = sampleDataFor("metric_card", "Conversion rate");
    expect(money.type === "metric" && money.format).toEqual({
      semanticType: "currency",
      currency: "USD",
    });
    expect(pct.type === "metric" && pct.format).toEqual({ semanticType: "percentage" });
  });

  it("produces well-formed timeseries and table payloads", () => {
    const ts = sampleDataFor("timeseries_chart", "Revenue over time");
    expect(ts.type === "timeseries" && ts.series[0].points.length).toBe(12);
    const table = sampleDataFor("data_table", "Recent orders");
    if (table.type !== "table") throw new Error();
    expect(table.rows.every((r) => r.length === table.columns.length)).toBe(true);
  });
});
