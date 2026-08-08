import { describe, expect, it } from "vitest";
import { LIGHT_THEME, dashboardSvg, fit, formatCompact, renderShapeSvg } from "./chart-svg.js";
import type { CanonicalDataShape } from "./data.js";

const options = { width: 400, height: 160, theme: LIGHT_THEME };

// The SVG is the picture. Asserting on its structure is how the drawing is
// tested without a rasteriser or a screenshot: the number of paths IS the number
// of lines drawn, and a missing axis label is a missing <text>.

describe("renderShapeSvg", () => {
  it("draws one path per series, and a dot for a lone point", () => {
    const two: CanonicalDataShape = {
      type: "timeseries",
      series: [
        {
          label: "a",
          points: [
            { timestamp: "2026-07-01T00:00:00Z", value: 1 },
            { timestamp: "2026-07-02T00:00:00Z", value: 3 },
          ],
        },
        {
          label: "b",
          points: [
            { timestamp: "2026-07-01T00:00:00Z", value: 2 },
            { timestamp: "2026-07-02T00:00:00Z", value: 1 },
          ],
        },
      ],
    };
    const svg = renderShapeSvg(two, options);
    expect(svg.match(/<path /g)).toHaveLength(2);
    // Two series means a legend, or nobody can tell which line is which.
    expect(svg).toContain(">a<");
    expect(svg).toContain(">b<");

    // A single point has no line to draw; without this it renders as nothing.
    const one: CanonicalDataShape = {
      type: "timeseries",
      series: [{ label: "a", points: [{ timestamp: "2026-07-01T00:00:00Z", value: 5 }] }],
    };
    const single = renderShapeSvg(one, options);
    expect(single).toContain("<circle");
    expect(single).not.toContain("<path");
  });

  it("scales a secondary-axis series against its own extent", () => {
    const data: CanonicalDataShape = {
      type: "timeseries",
      series: [
        {
          label: "revenue",
          axis: "left",
          points: [
            { timestamp: "2026-07-01T00:00:00Z", value: 0 },
            { timestamp: "2026-07-02T00:00:00Z", value: 1_000_000 },
          ],
        },
        {
          label: "orders",
          axis: "right",
          points: [
            { timestamp: "2026-07-01T00:00:00Z", value: 0 },
            { timestamp: "2026-07-02T00:00:00Z", value: 100 },
          ],
        },
      ],
    };
    const paths = [...renderShapeSvg(data, options).matchAll(/<path d="([^"]+)"/g)].map(
      (m) => m[1]
    );
    // Same shape, magnitudes 10,000× apart: on one scale the second line would
    // be flat on the baseline. Per-axis scaling makes the paths identical.
    expect(paths[0]).toBe(paths[1]);
  });

  it("gives a bar its share of the track, never zero width", () => {
    const data: CanonicalDataShape = {
      type: "bars",
      bars: [
        { label: "big", value: 100 },
        { label: "tiny", value: 0.0001 },
      ],
    };
    const widths = [...renderShapeSvg(data, options).matchAll(/<rect[^>]*width="([\d.]+)"/g)].map(
      (m) => Number(m[1])
    );
    // Two tracks and two fills; every fill is visible.
    expect(widths.length).toBe(4);
    expect(Math.min(...widths)).toBeGreaterThan(0);
  });

  it("right-aligns numeric table columns and left-aligns text ones", () => {
    const data: CanonicalDataShape = {
      type: "table",
      columns: ["SKU", "Units"],
      rows: [["A-1", 42]],
    };
    const svg = renderShapeSvg(data, options);
    expect(svg).toMatch(/text-anchor="end"[^>]*>Units</);
    expect(svg).toMatch(/text-anchor="start"[^>]*>SKU</);
  });

  it("colours a status by its level", () => {
    const critical = renderShapeSvg(
      { type: "status", level: "critical", headline: "down" },
      options
    );
    expect(critical).toContain(LIGHT_THEME.critical);
  });

  it("never lets data escape into markup", () => {
    const svg = renderShapeSvg(
      { type: "status", level: "ok", headline: "</text><script>alert(1)</script>" },
      options
    );
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&lt;/text&gt;");
  });
});

describe("dashboardSvg", () => {
  const widgets = [
    {
      title: "Revenue",
      span: 4,
      data: { type: "metric" as const, value: 10_700_000, unit: "USD" },
    },
    {
      title: "By region",
      span: 8,
      data: { type: "bars" as const, bars: [{ label: "NA", value: 5 }] },
    },
    { title: "Note", span: 12, text: "Signed off by finance." },
  ];

  it("is one self-contained document with no external references", () => {
    const { svg } = dashboardSvg({ title: "Q3", widgets });
    expect(svg.startsWith("<svg")).toBe(true);
    // A rasteriser fetches nothing: no <image>, no external CSS, no @font-face.
    expect(svg).not.toMatch(/<image|href=|@import|url\(/);
  });

  it("lays widgets out on the 12-column grid, wrapping to a new row", () => {
    const { svg, height } = dashboardSvg({ title: "Q3", widgets, width: 1200 });
    const cards = [
      ...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)"[^>]*rx="10"/g),
    ];
    expect(cards).toHaveLength(3);
    // 4-span then 8-span share a row; the 12-span starts the next one.
    const [x, y, w] = [1, 2, 3];
    expect(cards[0][w]).not.toBe(cards[1][w]); // 4-span is narrower than 8-span
    expect(cards[0][y]).toBe(cards[1][y]); // …and they share a row
    expect(Number(cards[1][x])).toBeGreaterThan(Number(cards[0][x])); // laid out left to right
    expect(Number(cards[2][y])).toBeGreaterThan(Number(cards[0][y])); // the 12-span wrapped
    // The document grows to fit its content rather than clipping it.
    expect(height).toBeGreaterThan(Number(cards[2][y]));
  });

  it("carries the title and subtitle", () => {
    const { svg } = dashboardSvg({ title: "Q3 sales", subtitle: "Built in 12s", widgets });
    expect(svg).toContain("Q3 sales");
    expect(svg).toContain("Built in 12s");
  });
});

describe("helpers", () => {
  it("compacts numbers the way every other genUI surface does", () => {
    expect(formatCompact(10_700_000)).toBe("10.7M");
    expect(formatCompact(1234)).toBe("1.2k");
    expect(formatCompact(0.5)).toBe("0.50");
  });

  it("truncates only what does not fit", () => {
    expect(fit("SKU", 11, 200)).toBe("SKU");
    expect(fit("a very long product name indeed", 11, 40)).toMatch(/…$/);
  });
});
