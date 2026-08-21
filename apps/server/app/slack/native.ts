import { type CanonicalDataShape, columnLabel, formatCompact } from "@genui/shared";
import type { DashboardWidget } from "../mcp/payload";
import type { SlackBlock } from "./blocks";

// ── Slack's own chart blocks ─────────────────────────────────────────────────
//
// Block Kit gained `data_visualization` (line/bar/area/pie) and `table`, so a
// dashboard can be drawn by Slack itself rather than shipped as a picture of
// one. That is strictly better where it applies: the charts are interactive,
// themed to the reader's Slack, legible on mobile, and the numbers stay
// selectable and searchable instead of being baked into pixels.
//
// It does not apply everywhere, and the limits are the design:
//
//   • MAX 2 data_visualization blocks per message. A dashboard routinely has
//     more charts than that, so something else must carry the rest — the image
//     renderer, then the text one.
//   • ≤20 points per series, ≤12 series, and every series must have a value at
//     every category. A 90-day series is resampled onto a shared axis rather
//     than truncated, because dropping the tail would silently change the trend.
//   • Labels ≤20 chars, titles ≤50, and 10,000 characters of table cells per
//     MESSAGE — a budget shared across tables, so it is tracked, not assumed.
//
// Everything here is pure: widgets in, blocks out.

/** Slack's cap. Not a style choice — a third chart block rejects the message. */
export const MAX_CHART_BLOCKS = 2;
const MAX_POINTS = 20;
const MAX_SERIES = 12;
const MAX_LABEL = 20;
const MAX_TITLE = 50;
const MAX_TABLE_ROWS = 12;
const MAX_TABLE_COLS = 8;
/** Slack's per-message budget across every table cell. */
export const TABLE_CHAR_BUDGET = 10_000;

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/** Category labels must be unique, or points collapse onto one column. */
function unique(labels: string[]): string[] {
  const seen = new Map<string, number>();
  return labels.map((label) => {
    const n = seen.get(label) ?? 0;
    seen.set(label, n + 1);
    if (n === 0) return label;
    const suffix = ` (${n + 1})`;
    return clip(label, MAX_LABEL - suffix.length) + suffix;
  });
}

function timeLabel(iso: string, spanMs: number): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return clip(iso, MAX_LABEL);
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return spanMs <= 3 * 86_400_000
    ? `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`
    : `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

interface NativeSeries {
  name: string;
  data: { label: string; value: number }[];
}

/**
 * Put every series on ONE shared category axis of at most {@link MAX_POINTS}
 * columns.
 *
 * Slack requires each series to carry a value at every category, and series in
 * a genUI payload need not share timestamps. So: bucket the whole time range
 * into equal columns and average each series within them. Averaging rather than
 * sampling because a 90-day series shown at 20 columns should keep the shape of
 * the trend, not whichever 20 days happened to land on a boundary; and an empty
 * bucket carries the previous value forward rather than reading as a drop to
 * zero, which would be a lie about the data.
 */
export function alignSeries(
  data: Extract<CanonicalDataShape, { type: "timeseries" }>
): { categories: string[]; series: NativeSeries[] } | undefined {
  const series = data.series
    .filter((s) => s.points.length > 0)
    .slice(0, MAX_SERIES)
    .map((s) => ({
      name: s.label,
      points: s.points
        .map((p) => ({ t: new Date(p.timestamp).getTime(), v: Number(p.value) }))
        .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
        .sort((a, b) => a.t - b.t),
    }))
    .filter((s) => s.points.length > 0);
  if (series.length === 0) return undefined;

  const times = series.flatMap((s) => s.points.map((p) => p.t));
  const tMin = Math.min(...times);
  const tMax = Math.max(...times);
  const distinct = new Set(times).size;
  const columns = Math.max(1, Math.min(MAX_POINTS, distinct));
  const width = (tMax - tMin) / columns || 1;

  const boundaries = Array.from({ length: columns }, (_, i) => tMin + width * i);
  const categories = unique(
    boundaries.map((t) => timeLabel(new Date(t).toISOString(), tMax - tMin))
  );

  const aligned = series.map((s) => {
    let carried = s.points[0].v;
    const data = boundaries.map((start, i) => {
      const end = i === columns - 1 ? Number.POSITIVE_INFINITY : start + width;
      const inBucket = s.points.filter((p) => p.t >= start && p.t < end);
      if (inBucket.length > 0) {
        carried = inBucket.reduce((sum, p) => sum + p.v, 0) / inBucket.length;
      }
      return { label: categories[i], value: round(carried) };
    });
    return { name: clip(s.name, MAX_LABEL), data };
  });

  // Series names must be unique or Slack rejects the block.
  const names = unique(aligned.map((s) => s.name));
  return { categories, series: aligned.map((s, i) => ({ ...s, name: names[i] })) };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * A widget as one of Slack's own chart blocks, or `undefined` when the shape has
 * no native equivalent (a single metric is not a chart; prose is not a chart).
 */
export function chartBlock(widget: DashboardWidget): SlackBlock | undefined {
  const data = widget.data;
  if (data === undefined) return undefined;
  const title = clip(widget.title ?? widget.id, MAX_TITLE);

  if (data.type === "bars") {
    const bars = data.bars.filter((b) => Number.isFinite(b.value)).slice(0, MAX_POINTS);
    if (bars.length === 0) return undefined;
    const categories = unique(bars.map((b) => clip(b.label, MAX_LABEL)));
    return {
      type: "data_visualization",
      title,
      chart: {
        type: "bar",
        series: [
          {
            name: clip(data.unit ?? "value", MAX_LABEL),
            data: bars.map((b, i) => ({ label: categories[i], value: round(b.value) })),
          },
        ],
        axis_config: {
          categories,
          ...(data.unit !== undefined && { y_label: clip(data.unit, MAX_TITLE) }),
        },
      },
    };
  }

  if (data.type === "timeseries") {
    const aligned = alignSeries(data);
    if (aligned === undefined) return undefined;
    const units = [...new Set(data.series.map((s) => s.unit).filter((u): u is string => !!u))];
    return {
      type: "data_visualization",
      title,
      chart: {
        type: "line",
        series: aligned.series,
        axis_config: {
          categories: aligned.categories,
          // Only when unambiguous: two series in different units share one axis
          // here, and labelling it with one of them would misstate the other.
          ...(units.length === 1 && { y_label: clip(units[0], MAX_TITLE) }),
        },
      },
    };
  }

  return undefined;
}

/** A table widget as Slack's native table block, or `undefined` if it will not fit. */
export function tableBlock(
  widget: DashboardWidget,
  charBudget: number
): { block: SlackBlock; charsUsed: number } | undefined {
  const data = widget.data;
  if (data?.type !== "table" || data.rows.length === 0 || data.columns.length === 0) {
    return undefined;
  }
  const columns = data.columns.slice(0, MAX_TABLE_COLS).map(columnLabel);
  const numeric = columns.map((_, i) =>
    data.rows.every((r) => r[i] === null || typeof r[i] === "number")
  );

  // Every cell is `raw_text`. Slack documents a `raw_number` cell type but its
  // live schema rejects one, and a table that fails validation takes the whole
  // message with it — so numbers are formatted here (2.2M, not 2212439, which
  // reads better anyway) and right-aligned through column_settings.
  type Cell = { type: "raw_text"; text: string };
  const header: Cell[] = columns.map((c) => ({ type: "raw_text", text: clip(c, 40) }));
  const rows: Cell[][] = [header];
  let chars = columns.reduce((n, c) => n + c.length, 0);

  for (const row of data.rows.slice(0, MAX_TABLE_ROWS)) {
    const cells: Cell[] = columns.map((_, i) => {
      const value = row[i];
      if (typeof value === "number") return { type: "raw_text", text: formatCompact(value) };
      return { type: "raw_text", text: clip(value === null ? "—" : String(value), 60) };
    });
    const size = cells.reduce((n, c) => n + c.text.length, 0);
    // Stop at the budget rather than posting a message Slack rejects wholesale.
    if (chars + size > charBudget) break;
    chars += size;
    rows.push(cells);
  }
  if (rows.length < 2) return undefined;

  return {
    block: {
      type: "table",
      rows,
      column_settings: numeric.map((isNumeric) => ({
        align: isNumeric ? "right" : "left",
        is_wrapped: false,
      })),
    },
    charsUsed: chars,
  };
}

/** Which representation a widget got, so the caller can place the leftovers. */
export interface NativeProjection {
  blocks: SlackBlock[];
  /** Widgets Slack cannot draw natively here — for the image/text fallback. */
  overflow: DashboardWidget[];
}

export interface NativeOptions {
  /** Renders the title/label line above each block. */
  label: (widget: DashboardWidget) => SlackBlock;
  /** Metric, status and prose have no chart form; the caller renders them. */
  simple: (widget: DashboardWidget) => SlackBlock[];
}

/**
 * Project a dashboard's widgets into native blocks, honouring Slack's limits and
 * reporting what did not fit.
 *
 * Order is preserved and the chart budget is spent first-come: the composer put
 * the widget that answers the question at the top, so that is the one that
 * should get a real chart when only two can.
 */
export function nativeProjection(
  widgets: readonly DashboardWidget[],
  options: NativeOptions
): NativeProjection {
  const blocks: SlackBlock[] = [];
  const overflow: DashboardWidget[] = [];
  let charts = 0;
  let tableChars = 0;

  for (const widget of widgets) {
    if (widget.data === undefined) {
      blocks.push(...options.simple(widget));
      continue;
    }
    if (widget.data.type === "metric" || widget.data.type === "status") {
      blocks.push(...options.simple(widget));
      continue;
    }
    if (widget.data.type === "table") {
      const table = tableBlock(widget, TABLE_CHAR_BUDGET - tableChars);
      if (table === undefined) {
        overflow.push(widget);
        continue;
      }
      tableChars += table.charsUsed;
      blocks.push(options.label(widget), table.block);
      continue;
    }
    if (charts >= MAX_CHART_BLOCKS) {
      overflow.push(widget);
      continue;
    }
    const chart = chartBlock(widget);
    if (chart === undefined) {
      overflow.push(widget);
      continue;
    }
    charts += 1;
    blocks.push(chart);
  }

  return { blocks, overflow };
}
