import { type CanonicalDataShape, columnLabel } from "@genui/shared";
import type { DashboardPayload, DashboardWidget } from "../mcp/payload";
import { t } from "./i18n";
import { nativeProjection } from "./native";

/**
 * "updated 2026-08-08 09:30 UTC". UTC deliberately, not the reader's zone: a Slack
 * message is read by a whole channel across time zones, so a stamp that means the
 * same thing to everyone beats one that is right for whoever the server is.
 */
function updatedFooter(fetchedAt: string): string {
  return t("updated {when} UTC", { when: fetchedAt.replace("T", " ").slice(0, 16) });
}

/** The notification line and screen-reader fallback — never decoration. */
function titleSummary(title: string, widgetCount: number): string {
  return t("{title} — {count, plural, one {# widget} other {# widgets}}", {
    title,
    count: widgetCount,
  });
}

// ── A genUI dashboard as Slack Block Kit ─────────────────────────────────────
//
// Slack renders neither HTML nor iframes, so "show me the dashboard" has to be
// answered in Slack's own vocabulary. This is the third projection of the SAME
// CanonicalDataShape the Lit widgets and the terminal renderer consume — blocks
// instead of DOM, unicode instead of SVG:
//
//   metric      → a headline number with its delta
//   bars        → proportional █ bars, longest first
//   timeseries  → a ▁▂▃▅▇ sparkline per series with its latest value
//   table       → a fixed-width code block (Slack has no table primitive)
//   status/note → a section with the level or the prose
//
// Deliberately NOT an image. A PNG would be prettier and would cost a headless
// renderer in the request path, arrive as an opaque blob nobody can search,
// select, or read on a screen reader, and still need a fallback for every client
// that shows alt text. Text blocks render instantly everywhere and stay legible
// in a mobile notification; the live page is one button away for the real thing.
//
// Pure: payload in, blocks out. No Slack client, no I/O.

/** Slack's own cap. Exceeding it makes the whole message fail, not truncate. */
const MAX_BLOCKS = 50;
/** Section text limit; Slack rejects the message above it. */
const MAX_SECTION_CHARS = 2900;
const SPARK_TICKS = "▁▂▃▄▅▆▇█";
/** Ticks per sparkline — a Slack code block wraps well past roughly this. */
const SPARK_WIDTH = 32;
const BAR_WIDTH = 18;
const MAX_BARS = 8;
const MAX_TABLE_ROWS = 8;
const MAX_TABLE_COLS = 5;
/** Slack's code-fence marker. Named because a literal one inside a template literal
 * has to be backslash-escaped three times over, which reads far worse than this. */
const FENCE = "```";

export interface SlackBlock {
  type: string;
  [key: string]: unknown;
}

function section(text: string): SlackBlock {
  return { type: "section", text: { type: "mrkdwn", text: clamp(text, MAX_SECTION_CHARS) } };
}

function context(text: string): SlackBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text: clamp(text, MAX_SECTION_CHARS) }] };
}

function clamp(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Slack mrkdwn has no escaping for these three; they must be entity-encoded. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function fmtNum(value: number): string {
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

/**
 * Average `values` down to at most `width` buckets.
 *
 * A 90-day series is 90 ticks, which wraps a Slack code block into an unreadable
 * ribbon on desktop and worse on a phone. Averaging (not sampling) keeps the
 * shape of the trend instead of showing whichever points happened to land on a
 * bucket boundary.
 */
function downsample(values: number[], width: number): number[] {
  if (values.length <= width) return values;
  const bucket = values.length / width;
  return Array.from({ length: width }, (_, i) => {
    const slice = values.slice(
      Math.floor(i * bucket),
      Math.max(Math.floor((i + 1) * bucket), Math.floor(i * bucket) + 1)
    );
    return slice.reduce((sum, v) => sum + v, 0) / slice.length;
  });
}

function sparkline(values: number[]): string {
  const finite = downsample(
    values.filter((v) => Number.isFinite(v)),
    SPARK_WIDTH
  );
  if (finite.length === 0) return "";
  const lo = Math.min(...finite);
  const hi = Math.max(...finite);
  const span = hi - lo || 1;
  return finite
    .map((v) => SPARK_TICKS[Math.min(7, Math.floor(((v - lo) / span) * 7.999))])
    .join("");
}

function padEnd(text: string, width: number): string {
  // `>`, not `>=`: a label that exactly fills its column fits, and eliding it
  // ("SKU" → "SK…") is both wrong and the most visible thing in the message.
  return text.length > width ? `${text.slice(0, width - 1)}…` : text.padEnd(width);
}

function renderMetric(data: Extract<CanonicalDataShape, { type: "metric" }>): string {
  const unit = data.unit ? ` ${escapeMrkdwn(data.unit)}` : "";
  const delta =
    typeof data.deltaPct === "number"
      ? `   ${data.deltaPct >= 0 ? "▲" : "▼"} ${Math.abs(data.deltaPct).toFixed(1)}%`
      : "";
  const label = data.label ? `\n${escapeMrkdwn(data.label)}` : "";
  return `*${fmtNum(data.value)}*${unit}${delta}${label}`;
}

function renderBars(data: Extract<CanonicalDataShape, { type: "bars" }>): string {
  const bars = data.bars
    .filter((b) => Number.isFinite(b.value))
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value));
  if (bars.length === 0) return "_no bars_";
  const max = Math.max(...bars.map((b) => Math.abs(b.value))) || 1;
  const width = Math.max(...bars.slice(0, MAX_BARS).map((b) => Math.min(b.label.length, 16)));
  const unit = data.unit ? ` ${data.unit}` : "";
  const lines = bars.slice(0, MAX_BARS).map((b) => {
    const filled = Math.max(1, Math.round((Math.abs(b.value) / max) * BAR_WIDTH));
    return `${padEnd(b.label, width)} ${"█".repeat(filled)} ${fmtNum(b.value)}${unit}`;
  });
  if (bars.length > MAX_BARS) lines.push(`… ${bars.length - MAX_BARS} more`);
  return `${FENCE}\n${lines.join("\n")}\n${FENCE}`;
}

function renderTimeseries(data: Extract<CanonicalDataShape, { type: "timeseries" }>): string {
  const series = data.series.filter((s) => s.points.length > 0);
  if (series.length === 0) return "_no points_";
  const width = Math.max(...series.map((s) => Math.min(s.label.length, 16)));
  const lines = series.map((s) => {
    const values = s.points.map((p) => Number(p.value));
    const last = values.at(-1) ?? 0;
    const first = values[0] ?? 0;
    // The trend over the window, which is what a sparkline is for — a reader
    // should not have to squint at the ticks to see which way it went.
    const change =
      first === 0
        ? ""
        : `  ${last >= first ? "▲" : "▼"}${Math.abs(((last - first) / Math.abs(first)) * 100).toFixed(0)}%`;
    const unit = s.unit ? ` ${s.unit}` : "";
    return `${padEnd(s.label, width)} ${sparkline(values)}  ${fmtNum(last)}${unit}${change}`;
  });
  return `${FENCE}\n${lines.join("\n")}\n${FENCE}`;
}

function renderTable(data: Extract<CanonicalDataShape, { type: "table" }>): string {
  if (data.rows.length === 0 || data.columns.length === 0) return "_no rows_";
  const columns = data.columns.slice(0, MAX_TABLE_COLS).map(columnLabel);
  const rows = data.rows
    .slice(0, MAX_TABLE_ROWS)
    .map((r) =>
      r
        .slice(0, MAX_TABLE_COLS)
        .map((v) => (v === null ? "—" : typeof v === "number" ? fmtNum(v) : String(v)))
    );
  const widths = columns.map((c, i) =>
    Math.min(18, Math.max(c.length, ...rows.map((r) => (r[i] ?? "").length)))
  );
  const line = (cells: string[]): string =>
    cells
      .map((cell, i) => padEnd(cell, widths[i] ?? 8))
      .join("  ")
      .trimEnd();
  const out = [line(columns), widths.map((w) => "─".repeat(w)).join("  "), ...rows.map(line)];
  const hidden: string[] = [];
  if (data.rows.length > MAX_TABLE_ROWS)
    hidden.push(`${data.rows.length - MAX_TABLE_ROWS} more rows`);
  if (data.columns.length > MAX_TABLE_COLS)
    hidden.push(`${data.columns.length - MAX_TABLE_COLS} more columns`);
  if (hidden.length > 0) out.push(`… ${hidden.join(", ")}`);
  return `${FENCE}\n${out.join("\n")}\n${FENCE}`;
}

function renderStatus(data: Extract<CanonicalDataShape, { type: "status" }>): string {
  const icon = data.level === "critical" ? "🔴" : data.level === "warning" ? "🟠" : "🟢";
  const detail = data.detail ? `\n${escapeMrkdwn(data.detail)}` : "";
  return `${icon} *${escapeMrkdwn(data.headline)}*${detail}`;
}

function renderBody(widget: DashboardWidget): string {
  if (widget.text !== undefined) return escapeMrkdwn(widget.text);
  if (widget.data === undefined) return `_${escapeMrkdwn(widget.unavailable ?? "no data")}_`;
  switch (widget.data.type) {
    case "metric":
      return renderMetric(widget.data);
    case "bars":
      return renderBars(widget.data);
    case "timeseries":
      return renderTimeseries(widget.data);
    case "table":
      return renderTable(widget.data);
    case "status":
      return renderStatus(widget.data);
  }
}

/** One widget: its title as a context line, its data as a section. */
export function widgetBlocks(widget: DashboardWidget): SlackBlock[] {
  const title = widget.title ?? widget.id;
  return [context(`*${escapeMrkdwn(title)}*`), section(renderBody(widget))];
}

export interface DashboardMessageOptions {
  /** Absolute URL of the live page, if the deployment knows its own origin. */
  publicUrl?: string;
  /** Shown under the title — how it got here ("generated in 12s", "refined"). */
  subtitle?: string;
}

/**
 * A whole dashboard as one Slack message.
 *
 * Block budget is real: Slack rejects a message over 50 blocks outright, so
 * widgets are dropped with a visible note rather than the message silently
 * failing to post.
 */
export function dashboardMessage(
  payload: DashboardPayload,
  options: DashboardMessageOptions = {}
): { text: string; blocks: SlackBlock[] } {
  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: clamp(payload.title, 150), emoji: true },
    },
  ];
  if (options.subtitle !== undefined) blocks.push(context(escapeMrkdwn(options.subtitle)));

  // Two blocks per widget, plus the header, subtitle, footer and its divider.
  const budget = Math.floor((MAX_BLOCKS - blocks.length - 2) / 2);
  const shown = payload.widgets.slice(0, budget);
  for (const widget of shown) blocks.push(...widgetBlocks(widget));

  const dropped = payload.widgets.length - shown.length;
  const footer: string[] = [];
  if (dropped > 0)
    footer.push(`${dropped} more widget${dropped === 1 ? "" : "s"} on the live page`);
  footer.push(updatedFooter(payload.fetchedAt));

  blocks.push({ type: "divider" });
  if (options.publicUrl !== undefined) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: footer.join(" · ") },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: t("Open live dashboard"), emoji: true },
        url: options.publicUrl,
        action_id: "genui_open_live",
      },
    });
  } else {
    blocks.push(context(footer.join(" · ")));
  }

  // `text` is the notification and the screen-reader fallback — never decoration.
  return { text: titleSummary(payload.title, payload.widgets.length), blocks };
}

/**
 * The preferred rendering: Slack draws the charts itself.
 *
 * `data_visualization` and `table` blocks beat both alternatives where they
 * apply — interactive, themed to the reader, legible on a phone, and the numbers
 * stay selectable and searchable rather than baked into pixels. They do not
 * always apply (Slack allows two chart blocks per message), so this returns what
 * did NOT fit and the caller decides how to carry it: as an image of the
 * remainder, or as the text rendering.
 */
export function dashboardNativeMessage(
  payload: DashboardPayload,
  options: DashboardMessageOptions = {}
): { text: string; blocks: SlackBlock[]; overflow: DashboardWidget[] } {
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: clamp(payload.title, 150), emoji: true } },
  ];
  if (options.subtitle !== undefined) blocks.push(context(escapeMrkdwn(options.subtitle)));

  const { blocks: widgetBlocks, overflow } = nativeProjection(payload.widgets, {
    label: (w) => context(`*${escapeMrkdwn(w.title ?? w.id)}*`),
    // A metric or a status is not a chart; it is a number and a word, and a
    // section says it better than any chart type Slack offers.
    simple: (w) => [context(`*${escapeMrkdwn(w.title ?? w.id)}*`), section(renderBody(w))],
  });
  blocks.push(...widgetBlocks);

  return {
    text: titleSummary(payload.title, payload.widgets.length),
    blocks,
    overflow,
  };
}

/** The footer: freshness, what got left out, and the way to the real page. */
export function footerBlocks(
  payload: DashboardPayload,
  options: DashboardMessageOptions & { droppedCount?: number } = {}
): SlackBlock[] {
  const parts: string[] = [];
  if (options.droppedCount !== undefined && options.droppedCount > 0) {
    parts.push(
      `${options.droppedCount} more widget${options.droppedCount === 1 ? "" : "s"} on the live page`
    );
  }
  parts.push(`updated ${payload.fetchedAt.replace("T", " ").slice(0, 16)} UTC`);
  const footer = parts.join(" · ");
  if (options.publicUrl === undefined) return [{ type: "divider" }, context(footer)];
  return [
    { type: "divider" },
    {
      type: "section",
      text: { type: "mrkdwn", text: footer },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: t("Open live dashboard"), emoji: true },
        url: options.publicUrl,
        action_id: "genui_open_live",
      },
    },
  ];
}

/** An uploaded image as a block, with the numbers kept in its alt text. */
export function imageBlock(fileId: string, altText: string): SlackBlock {
  return { type: "image", slack_file: { id: fileId }, alt_text: clamp(altText, 1900) };
}

/** One line per widget: what a screen reader, a notification and search get. */
export function summarize(widgets: readonly DashboardWidget[]): string {
  return widgets.map((w) => `${w.title ?? w.id}: ${describeWidget(w)}`).join(" · ");
}

/**
 * The image-led message: the rendered dashboard as one picture, with the title,
 * the provenance line and the live-page button around it.
 *
 * The `alt_text` and the notification `text` are not decoration — they are the
 * whole message for a screen reader, for a notification preview, and for search.
 * A picture that says nothing when it cannot be seen is a regression from the
 * text rendering it replaced, so the summary is carried either way.
 */
export function dashboardImageMessage(
  payload: DashboardPayload,
  fileId: string,
  options: DashboardMessageOptions = {}
): { text: string; blocks: SlackBlock[] } {
  const summary = payload.widgets
    .map((w) => `${w.title ?? w.id}: ${describeWidget(w)}`)
    .join(" · ");
  const blocks: SlackBlock[] = [
    { type: "header", text: { type: "plain_text", text: clamp(payload.title, 150), emoji: true } },
  ];
  if (options.subtitle !== undefined) blocks.push(context(escapeMrkdwn(options.subtitle)));
  blocks.push({
    type: "image",
    slack_file: { id: fileId },
    alt_text: clamp(`${payload.title}. ${summary}`, 1900),
  });
  const footer = updatedFooter(payload.fetchedAt);
  if (options.publicUrl !== undefined) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: footer },
      accessory: {
        type: "button",
        text: { type: "plain_text", text: t("Open live dashboard"), emoji: true },
        url: options.publicUrl,
        action_id: "genui_open_live",
      },
    });
  } else {
    blocks.push(context(footer));
  }
  return { text: `${payload.title} — ${summary}`, blocks };
}

/** A one-line description of a widget, for alt text and notifications. */
function describeWidget(widget: DashboardWidget): string {
  if (widget.text !== undefined) return clamp(widget.text, 120);
  if (widget.data === undefined) return widget.unavailable ?? "no data";
  const d = widget.data;
  switch (d.type) {
    case "metric":
      return `${fmtNum(d.value)}${d.unit ? ` ${d.unit}` : ""}`;
    case "bars":
      return d.bars
        .slice(0, 3)
        .map((b) => `${b.label} ${fmtNum(b.value)}`)
        .join(", ");
    case "timeseries":
      return d.series.map((s) => `${s.label} ${fmtNum(s.points.at(-1)?.value ?? 0)}`).join(", ");
    case "table":
      return `${d.rows.length} rows (${d.columns.slice(0, 4).map(columnLabel).join(", ")})`;
    case "status":
      return `${d.level}: ${d.headline}`;
  }
}

/** The published dashboards, as a pickable list. */
export function dashboardListMessage(
  dashboards: readonly { token: string; title: string; source: string }[],
  degraded?: "authoring-unavailable"
): { text: string; blocks: SlackBlock[] } {
  // A not-migrated authoring store omits its entries; say so, so a short list never reads as "none".
  const note =
    degraded === "authoring-unavailable"
      ? [
          context(
            t("Some dashboards are unavailable right now (authoring data is not migrated yet).")
          ),
        ]
      : [];
  if (dashboards.length === 0) {
    return {
      text: t("No published dashboards yet."),
      blocks: [
        section(t("No published dashboards yet — describe one and I'll build it.")),
        ...note,
      ],
    };
  }
  const lines = dashboards.slice(0, 20).map((d) => `• *${escapeMrkdwn(d.title)}*  \`${d.token}\``);
  return {
    text: t("{count, plural, one {# published dashboard} other {# published dashboards}}", {
      count: dashboards.length,
    }),
    blocks: [
      section(`*${t("Published dashboards")}*\n${lines.join("\n")}`),
      context(t("Say `open <name or token>` to render one here.")),
      ...note,
    ],
  };
}
