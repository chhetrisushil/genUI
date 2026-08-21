import { messageOf } from "@genui/i18n";
import {
  type CanonicalDataShape,
  type LayoutNode,
  type PublicLayoutSchema,
  type UIComponent,
  columnLabel,
} from "@genui/shared";

// ── The MCP Apps render payload ──────────────────────────────────────────────
//
// One flat, transport-shaped projection of a genUI dashboard for the pinned
// dashboard-host template. It is deliberately NOT either internal layout model:
//
//   • studio dashboards are a `PublicLayoutSchema` (flat components on a 12-col
//     grid with absolute x/y/w/h),
//   • authoring blueprints are a `LayoutNode` container/slot tree with fractional
//     sibling ordering,
//
// and the template must not learn both. It also carries DATA ONLY — no opaque
// handles, no provider spec, no tool names (vision §7.1/§9): what reaches the
// rendered iframe is what a public page viewer may see.
//
// Everything here is pure so the projection is unit-testable without a database.

/** One rendered card. `data` OR `text` OR `unavailable` — never a data source. */
export interface DashboardWidget {
  id: string;
  /** genUI widget type (metric_card, timeseries_chart, …) — provenance for the model. */
  type: string;
  title?: string;
  /** Columns of a 12-column grid. */
  span: number;
  data?: CanonicalDataShape;
  /** Inline prose for static widgets (`note`). */
  text?: string;
  /** Why this card has nothing to draw — rendered in place of the data. */
  unavailable?: string;
}

export interface DashboardPayload {
  /** Discriminator the template checks before adopting a payload. */
  kind: "genui.dashboard";
  /** The public token — the View echoes it to refresh through the ambient tool. */
  token: string;
  /** Which genUI workflow produced it. */
  source: "studio" | "authoring";
  title: string;
  /** Checkpoint id (studio) or content-addressed version hash (authoring). */
  version: string;
  widgets: DashboardWidget[];
  /** When the data was read — the template shows it as the freshness stamp. */
  fetchedAt: string;
  /** BCP-47 tag the strings below are in; the template formats its clock with it. */
  locale: string;
  /**
   * The template's own chrome text, already translated.
   *
   * The `ui://` template is CONTENT-PINNED: its body is hashed and the hash is
   * reviewed, so the server cannot substitute translated markup into it per
   * request without invalidating the pin for everyone. Shipping the strings as
   * data keeps one reviewed template serving every language.
   */
  strings: DashboardStrings;
}

/** Chrome text the template renders. Keys are stable; values are localized. */
export interface DashboardStrings {
  refresh: string;
  untitled: string;
  empty: string;
  refreshFailed: string;
  /** Already-formatted "3 widgets · live data 14:05" — plural rules are ours, not JS's. */
  meta: string;
}

/** Widgets that render from `config`/`props` instead of hydrated data. */
const STATIC_TEXT_TYPES = new Set(["note", "text_block"]);
/** Interactive widgets a chat-embedded, read-only View deliberately does not run. */
const INTERACTIVE_TYPES = new Set(["form", "controls", "time_range_picker"]);

const KNOWN_DATA_TYPES = new Set([
  "metric_card",
  "timeseries_chart",
  "bar_chart",
  "data_table",
  "status_card",
]);

function clampSpan(n: number | undefined): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return 12;
  return Math.min(12, Math.max(1, Math.round(n)));
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * Why a card has no data. A missing handle is a genuinely different fact from a
 * widget the host cannot run, and the difference is worth showing: one is a data
 * problem to chase, the other is a deliberate limit of the chat surface.
 */
function unavailableReason(type: string, hasHandle: boolean, hasData: boolean): string | undefined {
  if (INTERACTIVE_TYPES.has(type)) return "interactive controls are not available in chat";
  if (hasData) return undefined;
  if (!hasHandle) return KNOWN_DATA_TYPES.has(type) ? "no data source bound" : "nothing to render";
  return "no data returned";
}

function widgetFrom(input: {
  id: string;
  type: string;
  title?: string;
  span: number;
  handle?: string;
  text?: string;
  data: Record<string, CanonicalDataShape>;
}): DashboardWidget {
  const { id, type, title, span, handle, text } = input;
  if (STATIC_TEXT_TYPES.has(type) && text !== undefined) {
    return { id, type, ...(title !== undefined && { title }), span, text };
  }
  const data = handle !== undefined ? input.data[handle] : undefined;
  const reason = unavailableReason(type, handle !== undefined, data !== undefined);
  return {
    id,
    type,
    ...(title !== undefined && { title }),
    span,
    ...(data !== undefined && !INTERACTIVE_TYPES.has(type) && { data }),
    ...(reason !== undefined && { unavailable: reason }),
  };
}

/** Reading order on the 12-column grid: top row first, then left to right. */
function readingOrder(a: UIComponent, b: UIComponent): number {
  return a.position.y - b.position.y || a.position.x - b.position.x || a.id.localeCompare(b.id);
}

/** Project a studio dashboard (Flow 1) — a flat, absolutely-positioned layout. */
export function widgetsFromPublicLayout(
  layout: PublicLayoutSchema,
  data: Record<string, CanonicalDataShape>
): DashboardWidget[] {
  return [...layout.components].sort(readingOrder).map((component) =>
    widgetFrom({
      id: component.id,
      type: component.type,
      ...(textOf(messageOf(component.title ?? "")) !== undefined && {
        title: messageOf(component.title ?? ""),
      }),
      span: clampSpan(component.position.w),
      ...(component.opaqueHandle !== undefined && { handle: component.opaqueHandle }),
      ...(textOf(component.config?.text) !== undefined && {
        text: component.config?.text as string,
      }),
      data,
    })
  );
}

/**
 * Project an authoring blueprint (the developer workflow) — a container/slot
 * tree. Containers exist to nest and order, not to draw, so the walk flattens
 * them: the template renders one grid, and a widget's `span` already carries the
 * only layout intent that survives a chat-width iframe.
 */
export function widgetsFromBlueprintLayout(
  root: LayoutNode,
  data: Record<string, CanonicalDataShape>
): DashboardWidget[] {
  const out: DashboardWidget[] = [];
  const walk = (node: LayoutNode): void => {
    if (node.kind === "container") {
      for (const child of [...node.children].sort((a, b) => a.order.localeCompare(b.order))) {
        walk(child);
      }
      return;
    }
    out.push(
      widgetFrom({
        id: node.id,
        type: node.component.name,
        ...(textOf(node.props.title) !== undefined && { title: node.props.title as string }),
        span: clampSpan(node.span),
        ...(node.binding !== undefined && { handle: node.binding.opaqueHandle }),
        ...(textOf(node.props.text) !== undefined && { text: node.props.text as string }),
        data,
      })
    );
  };
  walk(root);
  return out;
}

/**
 * A one-line summary of the dashboard for the MODEL's context. The rendered
 * iframe is invisible to Claude, so the tool's text content has to say what was
 * drawn — otherwise the assistant is talking about a dashboard it cannot see.
 */
export function describePayload(payload: DashboardPayload): string {
  const lines = [
    `Rendered the genUI dashboard "${payload.title}" (${payload.widgets.length} widgets).`,
  ];
  for (const widget of payload.widgets) {
    const label = widget.title ?? widget.id;
    lines.push(`- ${label} [${widget.type}]: ${describeWidget(widget)}`);
  }
  return lines.join("\n");
}

function describeWidget(widget: DashboardWidget): string {
  if (widget.text !== undefined) return truncate(widget.text, 160);
  if (widget.unavailable !== undefined) return widget.unavailable;
  const data = widget.data;
  if (data === undefined) return "no data";
  switch (data.type) {
    case "metric": {
      const delta =
        typeof data.deltaPct === "number"
          ? ` (${data.deltaPct >= 0 ? "+" : ""}${data.deltaPct.toFixed(1)}%)`
          : "";
      return `${data.value}${data.unit ? ` ${data.unit}` : ""}${delta}`;
    }
    case "timeseries": {
      const points = data.series.reduce((n, s) => n + s.points.length, 0);
      return `${data.series.length} series, ${points} points (${data.series
        .map((s) => s.label)
        .join(", ")})`;
    }
    case "bars":
      return `${data.bars.length} bars: ${data.bars
        .slice(0, 5)
        .map((b) => `${b.label} ${b.value}`)
        .join(", ")}${data.bars.length > 5 ? ", …" : ""}`;
    case "table":
      return `${data.rows.length} rows × ${data.columns.length} columns (${data.columns.map(columnLabel).join(", ")})`;
    case "status":
      return `${data.level}: ${data.headline}`;
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
