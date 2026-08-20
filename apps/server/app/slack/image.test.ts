import { describe, expect, it } from "vitest";
import type { DashboardPayload } from "../mcp/payload";
import { ImageRenderError, canRenderText, renderDashboardImage } from "./image";

const PAYLOAD: DashboardPayload = {
  kind: "genui.dashboard",
  token: "pub_1",
  source: "studio",
  title: "Q3 sales",
  version: "ckpt_1",
  fetchedAt: "2026-08-08T09:30:00.000Z",
  locale: "en",
  strings: {
    refresh: "Refresh",
    untitled: "genUI dashboard",
    empty: "This dashboard has no widgets.",
    refreshFailed: "Could not refresh — the dashboard's data source did not respond.",
    meta: "3 widgets · live data 09:30",
  },
  widgets: [
    {
      id: "m",
      type: "metric_card",
      title: "Revenue",
      span: 4,
      data: { type: "metric", value: 10_700_000, unit: "USD", deltaPct: 4.2 },
    },
    {
      id: "b",
      type: "bar_chart",
      title: "By region",
      span: 8,
      data: {
        type: "bars",
        bars: [
          { label: "NA", value: 5 },
          { label: "EMEA", value: 3 },
        ],
      },
    },
  ],
};

const PNG_MAGIC = "89504e470d0a1a0a";

describe("renderDashboardImage", () => {
  it("produces a real PNG, not a stringified SVG", () => {
    const { png, width, height } = renderDashboardImage(PAYLOAD);
    expect(png.subarray(0, 8).toString("hex")).toBe(PNG_MAGIC);
    expect(png.length).toBeGreaterThan(1000);
    expect(width).toBe(1200);
    // Height follows the content; a fixed height would clip or pad it.
    expect(height).toBeGreaterThan(100);
  });

  it("grows with the dashboard instead of cropping it", () => {
    const tall = renderDashboardImage({
      ...PAYLOAD,
      widgets: Array.from({ length: 8 }, (_, i) => ({
        id: `w${i}`,
        type: "metric_card",
        title: `Metric ${i}`,
        span: 6,
        data: { type: "metric" as const, value: i },
      })),
    });
    expect(tall.height).toBeGreaterThan(renderDashboardImage(PAYLOAD).height);
  });

  it("refuses an empty dashboard rather than shipping a blank image", () => {
    // A blank PNG in a channel looks like data loss; an error falls back to text.
    expect(() => renderDashboardImage({ ...PAYLOAD, widgets: [] })).toThrow(ImageRenderError);
  });

  it("renders every canonical shape without throwing", () => {
    const all: DashboardPayload = {
      ...PAYLOAD,
      widgets: [
        { id: "1", type: "metric_card", span: 3, data: { type: "metric", value: 1 } },
        {
          id: "2",
          type: "timeseries_chart",
          span: 9,
          data: {
            type: "timeseries",
            series: [
              {
                label: "a",
                points: [
                  { timestamp: "2026-07-01T00:00:00Z", value: 1 },
                  { timestamp: "2026-07-02T00:00:00Z", value: 2 },
                ],
              },
            ],
          },
        },
        {
          id: "3",
          type: "bar_chart",
          span: 6,
          data: { type: "bars", bars: [{ label: "x", value: 1 }] },
        },
        {
          id: "4",
          type: "data_table",
          span: 6,
          data: { type: "table", columns: ["a", "b"], rows: [["x", 1]] },
        },
        {
          id: "5",
          type: "status_card",
          span: 6,
          data: { type: "status", level: "ok", headline: "fine" },
        },
        { id: "6", type: "note", span: 6, text: "prose" },
        {
          id: "7",
          type: "controls",
          span: 6,
          unavailable: "interactive controls are not available in chat",
        },
      ],
    };
    expect(() => renderDashboardImage(all)).not.toThrow();
  });
});

describe("canRenderText", () => {
  // The guard exists because resvg reports SUCCESS while silently dropping text
  // it has no font for — a chart with invisible labels, which is worse than no
  // chart. Boot checks this once so the fallback is a decision, not a surprise.
  it("reports whether this environment has a usable font", () => {
    expect(typeof canRenderText()).toBe("boolean");
  });
});
