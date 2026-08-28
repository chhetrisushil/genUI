import type { CanonicalDataShape } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { describeShape } from "./a11y.js";
import "./index.js";

// ── The widgets, driven by the data a generated blueprint actually carries ───
//
// A blueprint's widget is a (widget type, CanonicalDataShape) pair, and the
// shape came out of an LLM-authored reshape script. The e2e suite renders the
// corpus and proves the healthy cases work; it cannot reach the unhealthy ones,
// because the seeded database never produces them.
//
// This does. Every shape below is something a reshape script plausibly emits —
// an empty filter result, a single surviving point, a division by a count that
// was zero — mounted into the real component and checked for the two failures
// that are invisible from outside: a NaN reaching the DOM, and a widget that
// renders nothing at all while reporting itself perfectly healthy.
//
// Note `Infinity` in particular. The canonical-shape gate uses `z.number()`,
// which rejects NaN and ACCEPTS Infinity — so it is not a hypothetical here,
// it is a value the server will happily store and serve.

const ts = (values: number[], label = "Revenue"): CanonicalDataShape => ({
  type: "timeseries",
  series: [
    {
      label,
      unit: "USD",
      points: values.map((value, i) => ({
        timestamp: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
        value,
      })),
    },
  ],
});

const bars = (values: number[]): CanonicalDataShape => ({
  type: "bars",
  unit: "USD",
  bars: values.map((value, i) => ({ label: `R${i}`, value })),
});

/** The series out of a timeseries shape, narrowed — `ts` always builds one. */
const seriesOf = (shape: CanonicalDataShape) => (shape.type === "timeseries" ? shape.series : []);

/** (element, shape) pairs — a widget type and something it could be handed. */
const CASES: { el: string; name: string; data: CanonicalDataShape }[] = [
  { el: "gx-timeseries", name: "an ordinary series", data: ts([1, 5, 3, 9, 4]) },
  { el: "gx-timeseries", name: "a single surviving point", data: ts([42]) },
  { el: "gx-timeseries", name: "no points at all", data: ts([]) },
  { el: "gx-timeseries", name: "a perfectly flat series", data: ts([7, 7, 7, 7]) },
  {
    el: "gx-timeseries",
    name: "a series flat to within an ULP",
    data: ts([1, 1 + Number.EPSILON]),
  },
  { el: "gx-timeseries", name: "all zeroes", data: ts([0, 0, 0]) },
  { el: "gx-timeseries", name: "negative values", data: ts([-5, -10, -2]) },
  {
    el: "gx-timeseries",
    name: "an Infinity the gate let through",
    data: ts([1, Number.POSITIVE_INFINITY, 3]),
  },
  {
    el: "gx-timeseries",
    name: "a very long series",
    data: ts(Array.from({ length: 2000 }, (_, i) => Math.sin(i) * 100)),
  },
  {
    el: "gx-timeseries",
    name: "two series at different magnitudes",
    data: {
      type: "timeseries",
      series: [...seriesOf(ts([1, 2, 3])), ...seriesOf(ts([1e9, 2e9, 3e9], "Orders"))],
    },
  },

  { el: "gx-bar-chart", name: "ordinary bars", data: bars([10, 20, 30]) },
  { el: "gx-bar-chart", name: "no bars", data: bars([]) },
  { el: "gx-bar-chart", name: "all-zero bars", data: bars([0, 0, 0]) },
  { el: "gx-bar-chart", name: "a negative bar", data: bars([10, -5, 30]) },
  { el: "gx-bar-chart", name: "an Infinite bar", data: bars([10, Number.POSITIVE_INFINITY]) },

  {
    el: "gx-metric-card",
    name: "an ordinary metric",
    data: { type: "metric", value: 1234.5, unit: "USD", label: "Revenue" },
  },
  { el: "gx-metric-card", name: "zero", data: { type: "metric", value: 0, unit: "USD" } },
  {
    el: "gx-metric-card",
    name: "a negative delta",
    data: { type: "metric", value: 10, deltaPct: -42.5 },
  },
  {
    el: "gx-metric-card",
    name: "an Infinite value",
    data: { type: "metric", value: Number.POSITIVE_INFINITY, unit: "USD" },
  },
  {
    el: "gx-metric-card",
    name: "an Infinite delta",
    data: { type: "metric", value: 10, deltaPct: Number.POSITIVE_INFINITY },
  },

  {
    el: "gx-data-table",
    name: "an ordinary table",
    data: {
      type: "table",
      columns: ["SKU", "Units"],
      rows: [
        ["A", 1],
        ["B", 2],
      ],
    },
  },
  {
    el: "gx-data-table",
    name: "no rows",
    data: { type: "table", columns: ["SKU", "Units"], rows: [] },
  },
  {
    el: "gx-data-table",
    name: "nulls in a row",
    data: {
      type: "table",
      columns: ["SKU", "Units"],
      rows: [
        ["A", null],
        [null, 2],
      ],
    },
  },
  {
    el: "gx-data-table",
    name: "an Infinite cell",
    data: { type: "table", columns: ["SKU", "Units"], rows: [["A", Number.POSITIVE_INFINITY]] },
  },
  {
    el: "gx-data-table",
    name: "a ragged row",
    data: { type: "table", columns: ["A", "B", "C"], rows: [["only one"]] },
  },

  { el: "gx-status-card", name: "ok", data: { type: "status", level: "ok", headline: "All good" } },
  {
    el: "gx-status-card",
    name: "critical with detail",
    data: {
      type: "status",
      level: "critical",
      headline: "3 at reorder point",
      detail: "SKU-1, SKU-2",
    },
  },
];

async function mount(el: string, data: CanonicalDataShape): Promise<HTMLElement> {
  const node = document.createElement(el) as HTMLElement & { data?: CanonicalDataShape };
  node.data = data;
  document.body.append(node);
  await (node as unknown as { updateComplete: Promise<unknown> }).updateComplete;
  return node;
}

const markup = (node: HTMLElement) => node.shadowRoot?.innerHTML ?? "";

describe.each(CASES)("$el with $name", ({ el, data }) => {
  it("renders without throwing", async () => {
    const node = await mount(el, data);
    expect(node.shadowRoot).not.toBeNull();
  });

  // The one that matters. A NaN in an attribute is not a visual glitch — the
  // browser discards the whole path and draws nothing, silently.
  it("puts no NaN or Infinity into the DOM", async () => {
    const node = await mount(el, data);
    const html = markup(node);
    expect(html, "NaN reached the rendered markup").not.toMatch(/NaN/);
    expect(html, "Infinity reached the rendered markup").not.toMatch(/Infinity/);
  });

  it("never emits a path the browser would reject", async () => {
    const node = await mount(el, data);
    for (const p of Array.from(node.shadowRoot?.querySelectorAll("path") ?? [])) {
      const d = p.getAttribute("d") ?? "";
      if (d === "") continue;
      expect(d, "a path with no drawing command").toMatch(/[MmLlCcQqAaHhVv]/);
      expect(d).not.toMatch(/NaN|Infinity|undefined/);
    }
  });
});

describe("a widget with data always says what it is", () => {
  // The accessible description is generated from the same shape, so it is
  // exposed to exactly the inputs above — and a description reading
  // "chart of NaN points" is its own kind of broken.
  it.each(CASES)("$el with $name", ({ data }) => {
    const text = describeShape(data, "Test widget");
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/NaN|Infinity|undefined|\[object/);
  });
});

describe("a chart with real data draws marks", () => {
  // Separated from the cases above because an EMPTY series legitimately draws
  // nothing. These have data, so a blank result means the render path dropped
  // it — the exact failure an element-count assertion cannot see.
  const drawable: { el: string; data: CanonicalDataShape }[] = [
    { el: "gx-timeseries", data: ts([1, 5, 3, 9, 4]) },
    { el: "gx-timeseries", data: ts([7, 7, 7, 7]) },
    { el: "gx-timeseries", data: ts([-5, -10, -2]) },
    { el: "gx-bar-chart", data: bars([10, 20, 30]) },
    { el: "gx-bar-chart", data: bars([0, 0, 0]) },
  ];

  it.each(drawable)("$el", async ({ el, data }) => {
    const node = await mount(el, data);
    const marks = node.shadowRoot?.querySelectorAll("path, rect, circle, line") ?? [];
    expect(marks.length, "the widget drew nothing at all").toBeGreaterThan(0);
  });
});
