import { describe, expect, it } from "vitest";
import type { DashboardPayload } from "../mcp/payload";
import { dashboardListMessage, dashboardMessage, escapeMrkdwn } from "./blocks";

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
      span: 6,
      data: {
        type: "bars",
        unit: "USD",
        bars: [
          { label: "NA", value: 3_648_426 },
          { label: "EMEA", value: 2_503_939 },
        ],
      },
    },
    {
      id: "t",
      type: "timeseries_chart",
      title: "Trend",
      span: 8,
      data: {
        type: "timeseries",
        series: [
          {
            label: "Revenue",
            unit: "USD",
            points: [
              { timestamp: "2026-07-01T00:00:00.000Z", value: 100 },
              { timestamp: "2026-07-08T00:00:00.000Z", value: 180 },
            ],
          },
        ],
      },
    },
    {
      id: "tbl",
      type: "data_table",
      title: "Top products",
      span: 6,
      data: { type: "table", columns: ["SKU", "Units"], rows: [["A-1", 42]] },
    },
    { id: "n", type: "note", span: 12, text: "Signed off by finance." },
  ],
};

function textOf(blocks: unknown[]): string {
  return JSON.stringify(blocks);
}

describe("dashboardMessage", () => {
  const { text, blocks } = dashboardMessage(PAYLOAD, {
    publicUrl: "https://genui.test/p/pub_1",
    subtitle: "Built in 12s",
  });

  it("leads with the title and keeps a notification fallback", () => {
    expect(blocks[0]).toMatchObject({ type: "header" });
    // `text` is what a push notification and a screen reader get.
    expect(text).toContain("Q3 sales");
  });

  it("renders each canonical shape in Slack's own vocabulary", () => {
    const body = textOf(blocks);
    expect(body).toContain("10.7M"); // metric, compact
    expect(body).toContain("▲ 4.2%"); // its delta
    expect(body).toContain("█"); // bars
    expect(body).toMatch(/[▁▂▃▄▅▆▇█]/); // sparkline
    expect(body).toContain("SKU"); // table header
    expect(body).toContain("Signed off by finance."); // note prose
  });

  it("offers the live page rather than pretending chat is the whole product", () => {
    const button = blocks.at(-1) as { accessory?: { url?: string } };
    expect(button.accessory?.url).toBe("https://genui.test/p/pub_1");
  });

  it("stays inside Slack's 50-block limit, saying what it dropped", () => {
    const many: DashboardPayload = {
      ...PAYLOAD,
      widgets: Array.from({ length: 40 }, (_, i) => ({
        id: `w${i}`,
        type: "metric_card",
        title: `Metric ${i}`,
        span: 3,
        data: { type: "metric" as const, value: i },
      })),
    };
    const { blocks } = dashboardMessage(many, { publicUrl: "https://genui.test/p/x" });
    // Over the cap Slack rejects the entire message, so this must never exceed it.
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(textOf(blocks)).toMatch(/more widgets? on the live page/);
  });

  it("keeps a long series readable instead of wrapping the code block", () => {
    const { blocks } = dashboardMessage({
      ...PAYLOAD,
      widgets: [
        {
          id: "t",
          type: "timeseries_chart",
          span: 12,
          data: {
            type: "timeseries",
            series: [
              {
                label: "Revenue",
                points: Array.from({ length: 90 }, (_, i) => ({
                  timestamp: `2026-05-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z`,
                  value: Math.sin(i / 5) * 100 + 200,
                })),
              },
            ],
          },
        },
      ],
    });
    const spark = /[▁▂▃▄▅▆▇█]+/.exec(textOf(blocks))?.[0] ?? "";
    // 90 daily points would wrap on desktop and shred on a phone.
    expect(spark.length).toBeGreaterThan(8);
    expect(spark.length).toBeLessThanOrEqual(32);
  });

  it("never lets data forge Slack markup", () => {
    const { blocks } = dashboardMessage({
      ...PAYLOAD,
      widgets: [
        { id: "n", type: "note", span: 12, text: "<!channel> & <https://evil.test|click>" },
      ],
    });
    const body = textOf(blocks);
    expect(body).toContain("&lt;!channel&gt;");
    expect(body).not.toContain("<!channel>");
  });

  it("drops the button when the deployment does not know its own origin", () => {
    const { blocks } = dashboardMessage(PAYLOAD);
    expect(textOf(blocks)).not.toContain("accessory");
  });
});

describe("dashboardListMessage", () => {
  it("lists what can be opened", () => {
    const { blocks } = dashboardListMessage([
      { token: "pub_1", title: "Q3 sales", source: "studio" },
    ]);
    expect(textOf(blocks)).toContain("Q3 sales");
    expect(textOf(blocks)).toContain("pub_1");
  });

  it("invites a first dashboard instead of showing an empty list", () => {
    const { blocks } = dashboardListMessage([]);
    expect(textOf(blocks)).toMatch(/describe one/i);
  });
});

describe("escapeMrkdwn", () => {
  it("encodes exactly the three characters Slack treats as markup", () => {
    expect(escapeMrkdwn("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
  });
});
