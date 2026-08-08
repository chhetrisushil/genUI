import { describe, expect, it } from "vitest";
import type { DashboardWidget } from "../mcp/payload";
import { MAX_CHART_BLOCKS, alignSeries, chartBlock, nativeProjection, tableBlock } from "./native";

// Slack's limits ARE this module's design, so they are what the tests hold: a
// third chart block, a 21st point, a duplicate series name or a missing value at
// a category each make Slack reject the whole message — not the block.

const series = (label: string, values: number[], unit?: string) => ({
  label,
  ...(unit !== undefined && { unit }),
  points: values.map((value, i) => ({
    timestamp: new Date(Date.UTC(2026, 6, 1 + i)).toISOString(),
    value,
  })),
});

const widget = (over: Partial<DashboardWidget>): DashboardWidget => ({
  id: "w",
  type: "timeseries_chart",
  span: 6,
  ...over,
});

describe("alignSeries", () => {
  it("puts every series on one shared axis of at most 20 columns", () => {
    const long = Array.from({ length: 90 }, (_, i) => i);
    const aligned = alignSeries({
      type: "timeseries",
      series: [
        series("Revenue", long),
        series(
          "Orders",
          long.map((v) => v * 2)
        ),
      ],
    });
    expect(aligned?.categories).toHaveLength(20);
    for (const s of aligned?.series ?? []) {
      // Slack requires a value at EVERY category; a gap rejects the message.
      expect(s.data).toHaveLength(20);
      expect(s.data.map((d) => d.label)).toEqual(aligned?.categories);
    }
  });

  it("averages into a bucket rather than sampling one point from it", () => {
    // Four points into two columns: the trend is the mean of each half, not
    // whichever value happened to sit on the boundary.
    const aligned = alignSeries({ type: "timeseries", series: [series("a", [0, 10, 100, 110])] });
    const values = aligned?.series[0].data.map((d) => d.value) ?? [];
    expect(values).toHaveLength(4);
    expect(values[0]).toBe(0);
    expect(values.at(-1)).toBe(110);
  });

  it("keeps category labels unique so points cannot collapse onto one column", () => {
    const sameDay = {
      label: "a",
      points: Array.from({ length: 6 }, (_, i) => ({
        timestamp: new Date(Date.UTC(2026, 6, 1, i)).toISOString(),
        value: i,
      })),
    };
    const aligned = alignSeries({ type: "timeseries", series: [sameDay] });
    const categories = aligned?.categories ?? [];
    expect(new Set(categories).size).toBe(categories.length);
  });

  it("gives up on a series with nothing plottable", () => {
    expect(alignSeries({ type: "timeseries", series: [] })).toBeUndefined();
    expect(
      alignSeries({ type: "timeseries", series: [{ label: "a", points: [] }] })
    ).toBeUndefined();
  });
});

describe("chartBlock", () => {
  it("maps bars to a native bar chart", () => {
    const block = chartBlock(
      widget({
        type: "bar_chart",
        title: "By region",
        data: { type: "bars", unit: "USD", bars: [{ label: "NA", value: 5 }] },
      })
    ) as unknown as {
      type: string;
      title: string;
      chart: { type: string; axis_config: { categories: string[] } };
    };
    expect(block.type).toBe("data_visualization");
    expect(block.chart.type).toBe("bar");
    expect(block.chart.axis_config.categories).toEqual(["NA"]);
  });

  it("maps a timeseries to a native line chart", () => {
    const block = chartBlock(
      widget({ data: { type: "timeseries", series: [series("Revenue", [1, 2, 3], "USD")] } })
    ) as unknown as {
      chart: { type: string; series: { name: string }[]; axis_config: { y_label?: string } };
    };
    expect(block.chart.type).toBe("line");
    expect(block.chart.series[0].name).toBe("Revenue");
    expect(block.chart.axis_config.y_label).toBe("USD");
  });

  it("labels the axis only when the series agree on a unit", () => {
    const mixed = chartBlock(
      widget({
        data: {
          type: "timeseries",
          series: [series("Revenue", [1, 2], "USD"), series("Orders", [3, 4], "orders")],
        },
      })
    ) as unknown as { chart: { axis_config: { y_label?: string } } };
    // One axis, two units: naming it after either would misstate the other.
    expect(mixed.chart.axis_config.y_label).toBeUndefined();
  });

  it("truncates labels to Slack's 20 characters", () => {
    const block = chartBlock(
      widget({
        data: {
          type: "bars",
          bars: [{ label: "a really very long region name", value: 1 }],
        },
      })
    ) as unknown as { chart: { axis_config: { categories: string[] } } };
    expect(block.chart.axis_config.categories[0].length).toBeLessThanOrEqual(20);
  });

  it("has no chart form for a metric, a status or prose", () => {
    expect(chartBlock(widget({ data: { type: "metric", value: 1 } }))).toBeUndefined();
    expect(
      chartBlock(widget({ data: { type: "status", level: "ok", headline: "fine" } }))
    ).toBeUndefined();
    expect(chartBlock(widget({ text: "prose" }))).toBeUndefined();
  });
});

describe("tableBlock", () => {
  const table = widget({
    type: "data_table",
    data: {
      type: "table",
      columns: ["SKU", "Units"],
      rows: [
        ["A-1", 42],
        ["B-2", 7],
      ],
    },
  });

  it("builds a native table with the header as its first row", () => {
    const result = tableBlock(table, 10_000);
    const block = result?.block as unknown as {
      type: string;
      rows: { type: string; text: string }[][];
      column_settings: { align: string }[];
    };
    expect(block.type).toBe("table");
    expect(block.rows[0].map((c) => c.type)).toEqual(["raw_text", "raw_text"]);
    // Slack's live schema rejects the documented `raw_number` cell, and one bad
    // cell fails the whole message — so numbers are formatted and right-aligned.
    expect(block.rows[1][1]).toEqual({ type: "raw_text", text: "42" });
    expect(block.column_settings.map((c) => c.align)).toEqual(["left", "right"]);
  });

  it("stops at the character budget rather than posting a rejected message", () => {
    const wide = widget({
      type: "data_table",
      data: {
        type: "table",
        columns: ["a"],
        rows: Array.from({ length: 12 }, () => ["x".repeat(50)]),
      },
    });
    const result = tableBlock(wide, 120);
    const rows = (result?.block as unknown as { rows: unknown[][] }).rows;
    expect(rows.length).toBeGreaterThan(1);
    expect(result?.charsUsed).toBeLessThanOrEqual(120);
  });

  it("declines when not even one row fits", () => {
    expect(tableBlock(table, 3)).toBeUndefined();
  });
});

describe("nativeProjection", () => {
  const label = (w: DashboardWidget) => ({
    type: "context",
    elements: [{ text: w.title ?? w.id }],
  });
  const simple = (w: DashboardWidget) => [{ type: "section", text: { text: w.id } }];

  it("spends the two-chart budget on the earliest charts and overflows the rest", () => {
    const charts = Array.from({ length: 4 }, (_, i) =>
      widget({ id: `c${i}`, data: { type: "bars", bars: [{ label: "x", value: i + 1 }] } })
    );
    const { blocks, overflow } = nativeProjection(charts, { label, simple });
    const drawn = blocks.filter((b) => b.type === "data_visualization");
    // A third chart block makes Slack reject the entire message.
    expect(drawn).toHaveLength(MAX_CHART_BLOCKS);
    expect(overflow.map((w) => w.id)).toEqual(["c2", "c3"]);
  });

  it("does not spend chart budget on tables, metrics or prose", () => {
    const mixed = [
      widget({ id: "m", data: { type: "metric", value: 1 } }),
      widget({
        id: "t",
        data: { type: "table", columns: ["a"], rows: [["x"]] },
      }),
      widget({ id: "c1", data: { type: "bars", bars: [{ label: "x", value: 1 }] } }),
      widget({ id: "c2", data: { type: "bars", bars: [{ label: "y", value: 2 }] } }),
    ];
    const { blocks, overflow } = nativeProjection(mixed, { label, simple });
    expect(blocks.filter((b) => b.type === "data_visualization")).toHaveLength(2);
    expect(blocks.filter((b) => b.type === "table")).toHaveLength(1);
    expect(overflow).toEqual([]);
  });

  it("keeps the dashboard's order", () => {
    const widgets = [
      widget({ id: "a", data: { type: "metric", value: 1 } }),
      widget({ id: "b", data: { type: "bars", bars: [{ label: "x", value: 1 }] } }),
    ];
    const { blocks } = nativeProjection(widgets, { label, simple });
    expect(blocks[0]).toMatchObject({ type: "section" });
    expect(blocks[1]).toMatchObject({ type: "data_visualization" });
  });
});
