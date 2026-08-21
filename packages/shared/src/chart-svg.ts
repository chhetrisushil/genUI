import { type CanonicalDataShape, columnLabel } from "./data.js";
import { type Translate, englishSource } from "./i18n.js";

// ── Canonical shapes as SVG ──────────────────────────────────────────────────
//
// A server-side renderer for the same vocabulary the Lit widgets draw in a
// browser: metric, timeseries (dual-axis), bars, table, status. It exists
// because some surfaces cannot run a DOM — Slack, email, a PDF export — and
// those surfaces deserve the actual chart, not a description of one.
//
// Pure string building, no DOM and no dependencies, so it runs anywhere and is
// testable by reading its output. Text is measured by an approximation rather
// than a font metric (see `textWidth`): exact metrics would need a font engine,
// and being a few pixels out on a label is a much smaller problem than being
// unable to render at all.
//
// Everything is inline: no external fonts, no CSS, no images — a rasterizer or
// an <img> tag must be able to consume this on its own.

export interface ChartTheme {
  background: string;
  panel: string;
  border: string;
  text: string;
  dim: string;
  grid: string;
  series: string[];
  ok: string;
  warning: string;
  critical: string;
}

/** Light theme, because a chart lands on unknown backgrounds and must stay legible. */
export const LIGHT_THEME: ChartTheme = {
  background: "#ffffff",
  panel: "#ffffff",
  border: "#e2e8f0",
  text: "#0f172a",
  dim: "#64748b",
  grid: "#eef2f6",
  series: ["#2563eb", "#0891b2", "#7c3aed", "#d97706", "#db2777"],
  ok: "#16a34a",
  warning: "#d97706",
  critical: "#dc2626",
};

export const DARK_THEME: ChartTheme = {
  background: "#0d1117",
  panel: "#161b22",
  border: "#30363d",
  text: "#e6edf3",
  dim: "#8b949e",
  grid: "#21262d",
  series: ["#58a6ff", "#22d3ee", "#a78bfa", "#fbbf24", "#f472b6"],
  ok: "#4ade80",
  warning: "#fbbf24",
  critical: "#f87171",
};

const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, 'Liberation Sans', sans-serif";
const MONO = "'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace";

/** XML-escape a value that came from data. */
export function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Approximate rendered width in pixels.
 *
 * No font engine here, so this is a per-character average calibrated for the
 * sans stack above. It is used only to decide where to truncate, so erring
 * slightly wide is the safe direction: a label ends a touch early rather than
 * colliding with the next column.
 */
export function textWidth(text: string, fontSize: number): number {
  return text.length * fontSize * 0.58;
}

/** Truncate to fit `maxWidth`, with an ellipsis when it does not. */
export function fit(text: string, fontSize: number, maxWidth: number): string {
  if (textWidth(text, fontSize) <= maxWidth) return text;
  const perChar = fontSize * 0.58;
  const keep = Math.max(1, Math.floor(maxWidth / perChar) - 1);
  return `${text.slice(0, keep)}…`;
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const abs = Math.abs(value);
  const trim = (v: number): string => {
    const rounded = Math.round(v * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  };
  if (abs >= 1e9) return `${trim(value / 1e9)}B`;
  if (abs >= 1e6) return `${trim(value / 1e6)}M`;
  if (abs >= 1e3) return `${trim(value / 1e3)}k`;
  if (abs > 0 && abs < 1) return value.toFixed(2);
  return trim(value);
}

// Listed as literals rather than derived from Intl so the extractor can see them,
// and so the abbreviations stay short enough for the fixed axis width this renderer
// measures against. UTC throughout: one image is read by a whole channel.
const months = (t: Translate): string[] => [
  t("Jan"),
  t("Feb"),
  t("Mar"),
  t("Apr"),
  t("May"),
  t("Jun"),
  t("Jul"),
  t("Aug"),
  t("Sep"),
  t("Oct"),
  t("Nov"),
  t("Dec"),
];

export function formatTime(iso: string, spanMs: number, t: Translate = englishSource): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  if (spanMs <= 3 * 86_400_000) {
    return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  }
  return t("{month} {day}", { month: months(t)[d.getUTCMonth()], day: d.getUTCDate() });
}

interface TextOptions {
  size?: number;
  fill?: string;
  weight?: number;
  anchor?: "start" | "middle" | "end";
  mono?: boolean;
}

function text(x: number, y: number, value: string, options: TextOptions = {}): string {
  const {
    size = 12,
    fill = LIGHT_THEME.text,
    weight = 400,
    anchor = "start",
    mono = false,
  } = options;
  return `<text x="${round(x)}" y="${round(y)}" font-family="${mono ? MONO : FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}">${esc(value)}</text>`;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface WidgetRender {
  /** SVG fragment, positioned from (0,0) — the caller translates it into place. */
  body: string;
  /** Minimum height this widget needs at the given width. */
  height: number;
}

export interface RenderOptions {
  width: number;
  height: number;
  theme: ChartTheme;
  /**
   * Translator for the few words this renderer draws. Injected rather than imported
   * because the SAME function serves the browser (one ambient locale) and the
   * server's Slack image path (a locale per deployment) — only the caller knows
   * which. Defaults to English.
   *
   * Note `formatCompact`'s k/M/B suffixes are deliberately NOT routed through this:
   * the layout measures text against a fixed-width estimate, and a locale-specific
   * compact form would change those widths. They stay English for now.
   */
  translate?: Translate;
}

// ── Per-shape renderers ──────────────────────────────────────────────────────

function renderMetric(
  data: Extract<CanonicalDataShape, { type: "metric" }>,
  o: RenderOptions
): string {
  const t = o.theme;
  const value = formatCompact(data.value);
  const size = Math.min(44, Math.max(24, o.width / Math.max(4, value.length + 2)));
  const parts = [text(0, size, value, { size, weight: 650, fill: t.text })];
  let x = textWidth(value, size) + 8;
  if (data.unit !== undefined) {
    parts.push(text(x, size, data.unit, { size: 13, fill: t.dim }));
    x += textWidth(data.unit, 13) + 10;
  }
  if (typeof data.deltaPct === "number") {
    const up = data.deltaPct >= 0;
    const label = `${up ? "▲" : "▼"} ${Math.abs(data.deltaPct).toFixed(1)}%`;
    parts.push(text(x, size, label, { size: 12, weight: 600, fill: up ? t.ok : t.critical }));
  }
  if (data.label !== undefined) {
    parts.push(text(0, size + 20, fit(data.label, 12, o.width), { size: 12, fill: t.dim }));
  }
  return parts.join("");
}

function renderStatus(
  data: Extract<CanonicalDataShape, { type: "status" }>,
  o: RenderOptions
): string {
  const t = o.theme;
  const colour =
    data.level === "critical" ? t.critical : data.level === "warning" ? t.warning : t.ok;
  const parts = [
    `<circle cx="7" cy="12" r="6" fill="${colour}" />`,
    text(22, 17, fit(data.headline, 15, o.width - 30), { size: 15, weight: 600, fill: t.text }),
  ];
  if (data.detail !== undefined) {
    parts.push(text(0, 38, fit(data.detail, 12, o.width), { size: 12, fill: t.dim }));
  }
  return parts.join("");
}

function renderBars(data: Extract<CanonicalDataShape, { type: "bars" }>, o: RenderOptions): string {
  const t = o.theme;
  const bars = data.bars
    .filter((b) => Number.isFinite(b.value))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, 10);
  if (bars.length === 0)
    return text(0, 16, (o.translate ?? englishSource)("no data"), { size: 12, fill: t.dim });

  const max = Math.max(...bars.map((b) => Math.abs(b.value))) || 1;
  const rowH = Math.min(28, Math.max(16, o.height / bars.length));
  const barH = Math.max(6, rowH - 10);
  const labelW = Math.min(150, Math.max(...bars.map((b) => textWidth(b.label, 12))) + 8);
  const valueW = 78;
  const trackW = Math.max(20, o.width - labelW - valueW);

  return bars
    .map((b, i) => {
      const y = i * rowH;
      const w = Math.max(2, (Math.abs(b.value) / max) * trackW);
      const unit = data.unit !== undefined ? ` ${data.unit}` : "";
      return [
        text(0, y + barH, fit(b.label, 12, labelW - 8), { size: 12, fill: t.dim }),
        `<rect x="${round(labelW)}" y="${round(y + barH - barH)}" width="${round(trackW)}" height="${barH}" rx="3" fill="${t.grid}" />`,
        `<rect x="${round(labelW)}" y="${round(y + barH - barH)}" width="${round(w)}" height="${barH}" rx="3" fill="${t.series[0]}" />`,
        text(labelW + trackW + 8, y + barH, `${formatCompact(b.value)}${unit}`, {
          size: 12,
          fill: t.text,
        }),
      ].join("");
    })
    .join("");
}

function renderTimeseries(
  data: Extract<CanonicalDataShape, { type: "timeseries" }>,
  o: RenderOptions
): string {
  const t = o.theme;
  const series = data.series.filter((s) => s.points.length > 0);
  if (series.length === 0)
    return text(0, 16, (o.translate ?? englishSource)("no data"), { size: 12, fill: t.dim });

  // Series may declare a secondary axis; one scale would flatten the smaller of
  // two magnitudes into the baseline (the reason CanonicalDataShape has `axis`).
  const hasRight = series.some((s) => s.axis === "right");
  const padL = 46;
  const padR = hasRight ? 46 : 8;
  const padT = 6;
  const padB = series.length > 1 ? 34 : 20;
  const plotW = Math.max(20, o.width - padL - padR);
  const plotH = Math.max(20, o.height - padT - padB);

  const extent = {
    left: { lo: Number.POSITIVE_INFINITY, hi: Number.NEGATIVE_INFINITY },
    right: { lo: Number.POSITIVE_INFINITY, hi: Number.NEGATIVE_INFINITY },
  };
  let tMin = Number.POSITIVE_INFINITY;
  let tMax = Number.NEGATIVE_INFINITY;
  for (const s of series) {
    const e = extent[s.axis === "right" ? "right" : "left"];
    for (const p of s.points) {
      const v = Number(p.value);
      if (Number.isFinite(v)) {
        e.lo = Math.min(e.lo, v);
        e.hi = Math.max(e.hi, v);
      }
      const time = new Date(p.timestamp).getTime();
      if (Number.isFinite(time)) {
        tMin = Math.min(tMin, time);
        tMax = Math.max(tMax, time);
      }
    }
  }
  for (const side of ["left", "right"] as const) {
    const e = extent[side];
    if (!Number.isFinite(e.lo)) {
      e.lo = 0;
      e.hi = 1;
    } else if (e.lo === e.hi) {
      e.lo -= 1;
      e.hi += 1;
    } else if (e.lo > 0) e.lo = 0;
  }
  const span = tMax - tMin || 1;
  const x = (time: number): number => padL + ((time - tMin) / span) * plotW;
  const y = (v: number, side?: string): number => {
    const e = extent[side === "right" ? "right" : "left"];
    return padT + (1 - (v - e.lo) / (e.hi - e.lo)) * plotH;
  };

  const parts: string[] = [];
  for (const f of [0, 0.5, 1]) {
    const leftValue = extent.left.lo + (extent.left.hi - extent.left.lo) * (1 - f);
    const yy = y(leftValue, "left");
    parts.push(
      `<line x1="${padL}" x2="${round(padL + plotW)}" y1="${round(yy)}" y2="${round(yy)}" stroke="${t.grid}" stroke-width="1" />`,
      text(padL - 6, yy + 3, formatCompact(leftValue), { size: 9, fill: t.dim, anchor: "end" })
    );
    if (hasRight) {
      const rightValue = extent.right.lo + (extent.right.hi - extent.right.lo) * (1 - f);
      parts.push(
        text(padL + plotW + 6, yy + 3, formatCompact(rightValue), { size: 9, fill: t.dim })
      );
    }
  }

  series.forEach((s, i) => {
    const points = s.points
      .map((p) => ({ t: new Date(p.timestamp).getTime(), v: Number(p.value) }))
      .filter((p) => Number.isFinite(p.t) && Number.isFinite(p.v))
      .sort((a, b) => a.t - b.t);
    if (points.length === 0) return;
    const colour = t.series[i % t.series.length];
    const d = points
      .map((p, j) => `${j === 0 ? "M" : "L"}${round(x(p.t))} ${round(y(p.v, s.axis))}`)
      .join(" ");
    // A single point is a dot, not a path — an invisible line reads as "broken".
    parts.push(
      points.length === 1
        ? `<circle cx="${round(x(points[0].t))}" cy="${round(y(points[0].v, s.axis))}" r="3" fill="${colour}" />`
        : `<path d="${d}" fill="none" stroke="${colour}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />`
    );
  });

  for (const [i, time] of [tMin, tMin + span / 2, tMax].entries()) {
    parts.push(
      text(
        x(time),
        padT + plotH + 14,
        formatTime(new Date(time).toISOString(), span, o.translate ?? englishSource),
        {
          size: 9,
          fill: t.dim,
          anchor: i === 0 ? "start" : i === 2 ? "end" : "middle",
        }
      )
    );
  }

  if (series.length > 1) {
    let lx = padL;
    series.forEach((s, i) => {
      const colour = t.series[i % t.series.length];
      const label = `${s.label}${s.unit !== undefined ? ` (${s.unit})` : ""}${hasRight && s.axis === "right" ? " ↦" : ""}`;
      parts.push(
        `<rect x="${round(lx)}" y="${round(o.height - 9)}" width="8" height="8" rx="2" fill="${colour}" />`,
        text(lx + 12, o.height - 2, label, { size: 10, fill: t.dim })
      );
      lx += 12 + textWidth(label, 10) + 14;
    });
  }
  return parts.join("");
}

function renderTable(
  data: Extract<CanonicalDataShape, { type: "table" }>,
  o: RenderOptions
): string {
  const t = o.theme;
  if (data.rows.length === 0 || data.columns.length === 0) {
    return text(0, 16, "no rows", { size: 12, fill: t.dim });
  }
  const rowH = 20;
  const maxRows = Math.max(1, Math.floor((o.height - rowH) / rowH));
  const rows = data.rows.slice(0, maxRows);
  const numeric = data.columns.map((_, i) =>
    rows.every((r) => r[i] === null || typeof r[i] === "number")
  );
  // Give every column its natural share of the width, capped so one long text
  // column cannot squeeze the numbers out of the frame.
  const natural = data.columns.map((c, i) =>
    Math.max(textWidth(columnLabel(c), 11), ...rows.map((r) => textWidth(cell(r[i]), 11)))
  );
  const total = natural.reduce((a, b) => a + b, 0) || 1;
  const gap = 12;
  const usable = o.width - gap * (data.columns.length - 1);
  const widths = natural.map((n) => Math.max(28, (n / total) * usable));

  const parts: string[] = [];
  let x = 0;
  data.columns.forEach((c, i) => {
    const w = widths[i];
    parts.push(
      text(numeric[i] ? x + w : x, 12, fit(columnLabel(c), 11, w), {
        size: 11,
        fill: t.dim,
        weight: 600,
        anchor: numeric[i] ? "end" : "start",
      })
    );
    x += w + gap;
  });
  parts.push(
    `<line x1="0" x2="${round(o.width)}" y1="17" y2="17" stroke="${t.border}" stroke-width="1" />`
  );

  rows.forEach((row, r) => {
    let cx = 0;
    const y = 17 + (r + 1) * rowH;
    data.columns.forEach((_, i) => {
      const w = widths[i];
      parts.push(
        text(numeric[i] ? cx + w : cx, y, fit(cell(row[i]), 11, w), {
          size: 11,
          fill: t.text,
          anchor: numeric[i] ? "end" : "start",
          mono: numeric[i],
        })
      );
      cx += w + gap;
    });
  });
  if (data.rows.length > rows.length) {
    parts.push(
      text(0, 17 + (rows.length + 1) * rowH, `… ${data.rows.length - rows.length} more rows`, {
        size: 10,
        fill: t.dim,
      })
    );
  }
  return parts.join("");
}

function cell(value: string | number | null): string {
  return value === null ? "—" : typeof value === "number" ? formatCompact(value) : value;
}

/** Render one canonical shape into an SVG fragment sized to (width, height). */
export function renderShapeSvg(data: CanonicalDataShape, o: RenderOptions): string {
  switch (data.type) {
    case "metric":
      return renderMetric(data, o);
    case "status":
      return renderStatus(data, o);
    case "bars":
      return renderBars(data, o);
    case "timeseries":
      return renderTimeseries(data, o);
    case "table":
      return renderTable(data, o);
  }
}

// ── The dashboard sheet ──────────────────────────────────────────────────────

export interface SheetWidget {
  title?: string;
  /** Columns of a 12-column grid. */
  span: number;
  data?: CanonicalDataShape;
  /** Prose for a static widget. */
  text?: string;
  /** Why there is nothing to draw. */
  unavailable?: string;
}

export interface SheetOptions {
  title: string;
  subtitle?: string;
  widgets: readonly SheetWidget[];
  width?: number;
  theme?: ChartTheme;
  /** See RenderOptions.translate. Defaults to English. */
  translate?: Translate;
}

/** Height a widget's body needs, before its card chrome. */
function bodyHeight(widget: SheetWidget): number {
  const data = widget.data;
  if (data === undefined) return widget.text !== undefined ? 40 : 28;
  switch (data.type) {
    case "metric":
      return 62;
    case "status":
      return data.detail !== undefined ? 48 : 28;
    case "bars":
      return Math.min(10, data.bars.length) * 26 + 4;
    case "table":
      return 24 + Math.min(8, data.rows.length) * 20 + (data.rows.length > 8 ? 16 : 0);
    case "timeseries":
      return 150;
  }
}

/**
 * The whole dashboard as ONE self-contained SVG, laid out on the same 12-column
 * grid the web page uses.
 *
 * One image rather than one per widget: a dashboard is a composition — the
 * metric next to the trend that explains it — and five separate uploads would
 * arrive as five separate things to scroll past, out of order on a slow network.
 */
export function dashboardSvg(options: SheetOptions): {
  svg: string;
  width: number;
  height: number;
} {
  const width = options.width ?? 1200;
  const theme = options.theme ?? LIGHT_THEME;
  const translate = options.translate ?? englishSource;
  const pad = 20;
  const gap = 14;
  const cardPad = 14;
  const titleH = 20;
  const columnW = (width - pad * 2 - gap * 11) / 12;

  const headerH = options.subtitle === undefined ? 42 : 60;
  const parts: string[] = [];
  let y = pad + headerH;
  let rowX = pad;
  let rowHeight = 0;
  let usedInRow = 0;

  for (const widget of options.widgets) {
    const span = Math.min(12, Math.max(1, Math.round(widget.span) || 12));
    if (usedInRow + span > 12) {
      y += rowHeight + gap;
      rowX = pad;
      usedInRow = 0;
      rowHeight = 0;
    }
    const cardW = span * columnW + (span - 1) * gap;
    const innerW = cardW - cardPad * 2;
    const bodyH = bodyHeight(widget);
    const cardH = cardPad * 2 + (widget.title !== undefined ? titleH : 0) + bodyH;

    const bodyY = y + cardPad + (widget.title !== undefined ? titleH : 0);
    parts.push(
      `<rect x="${round(rowX)}" y="${round(y)}" width="${round(cardW)}" height="${round(cardH)}" rx="10" fill="${theme.panel}" stroke="${theme.border}" />`
    );
    if (widget.title !== undefined) {
      parts.push(
        text(rowX + cardPad, y + cardPad + 12, fit(widget.title.toUpperCase(), 11, innerW), {
          size: 11,
          fill: theme.dim,
          weight: 600,
        })
      );
    }
    const inner =
      widget.data !== undefined
        ? renderShapeSvg(widget.data, { width: innerW, height: bodyH, theme })
        : widget.text !== undefined
          ? wrapText(widget.text, innerW, theme)
          : text(0, 14, widget.unavailable ?? translate("no data"), { size: 12, fill: theme.dim });
    parts.push(`<g transform="translate(${round(rowX + cardPad)}, ${round(bodyY)})">${inner}</g>`);

    rowX += cardW + gap;
    usedInRow += span;
    rowHeight = Math.max(rowHeight, cardH);
  }

  const height = y + rowHeight + pad;
  const header = [
    text(pad, pad + 22, fit(options.title, 22, width - pad * 2), {
      size: 22,
      weight: 650,
      fill: theme.text,
    }),
    ...(options.subtitle === undefined
      ? []
      : [
          text(pad, pad + 42, fit(options.subtitle, 12, width - pad * 2), {
            size: 12,
            fill: theme.dim,
          }),
        ]),
  ].join("");

  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${round(width)}" height="${round(height)}" viewBox="0 0 ${round(width)} ${round(height)}"><rect width="${round(width)}" height="${round(height)}" fill="${theme.background}" />${header}${parts.join("")}</svg>`,
    width,
    height,
  };
}

/** Naive greedy wrap for prose widgets — two lines, then ellipsis. */
function wrapText(value: string, width: number, theme: ChartTheme): string {
  const words = value.split(/\s+/);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line === "" ? word : `${line} ${word}`;
    if (textWidth(candidate, 12) > width && line !== "") {
      lines.push(line);
      line = word;
      if (lines.length === 2) break;
    } else line = candidate;
  }
  if (lines.length < 2 && line !== "") lines.push(line);
  return lines
    .map((l, i) =>
      text(0, 14 + i * 16, i === 1 ? fit(l, 12, width) : l, { size: 12, fill: theme.text })
    )
    .join("");
}
