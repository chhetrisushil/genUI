import type { MessageLike } from "@genui/i18n";
import type { FilterCatalogue } from "./filters.js";

/**
 * The Public UI Schema (vision doc §7.1). This is everything the client is
 * allowed to know about a dashboard: visual structure plus opaque data
 * pointers. Tool names, parameters, and execution graphs never appear here.
 */

export type HydrationPriority = "P0" | "P1" | "P2";

export interface ActionToken {
  tokenId: string;
  requiresRehydration: boolean;
}

export interface GridPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The built-in widget types every client renders. */
export type KnownComponentType =
  | "timeseries_chart"
  | "bar_chart"
  | "metric_card"
  | "data_table"
  | "status_card";

/**
 * A widget component type. The built-ins are suggested for autocomplete, but the
 * type is OPEN — the server-side widget registry (compose/catalogue.ts) is the
 * source of truth, so new widgets can be added without a shared-package change.
 * Renderers switch on the known types and fall back gracefully for the rest.
 */
export type ComponentType = KnownComponentType | (string & {});

/** How a view arranges its components. "grid" is the classic 12-col dashboard;
 * the others are non-grid layouts for generic output (forms, wizards, docs). */
export type ViewKind = "grid" | "form" | "wizard" | "doc" | "stack";

// User-visible text is `MessageLike`: either a bare string, or a
// { key, defaultMessage } message (localization PRD §9–10). The union is what
// makes adopting keys additive — every layout stored before keys existed is
// still a valid layout, keeps its content-addressed versionHash, and renders
// unchanged. Read one with `messageOf()`, which is total over both forms.

/** A named section of a layout. A layout with no `views` is one implicit grid. */
export interface View {
  id: string;
  kind: ViewKind;
  title?: MessageLike;
}

export interface UIComponent {
  id: string;
  type: ComponentType;
  title?: MessageLike;
  /** WHAT = primary requested metric; WHY = supporting context (vision §2.1). */
  role?: "what" | "why";
  position: GridPosition;
  /** The view this component belongs to (omit ⇒ the first/default view). */
  viewId?: string;
  /** Opaque data pointer, e.g. "OPQ_001". The only data identity the client sees. */
  opaqueHandle?: string;
  priority: HydrationPriority;
  /** Widget-specific display config (units, series labels, column order…). */
  config?: Record<string, unknown>;
  actions?: Record<string, ActionToken>;
}

/** A named relative window the time-range picker offers. */
export type TimeRangePreset = "24h" | "7d" | "30d" | "90d" | "12m";

/** A dashboard-level time window. A `preset` is a relative window resolved
 * against "now" at hydration; `from`/`to` are explicit ISO instants (custom). */
export interface TimeRange {
  preset?: TimeRangePreset;
  from?: string;
  to?: string;
}

export interface PublicLayoutSchema {
  blueprintId: string;
  title: MessageLike;
  /** The flat, canonical component list — every component across every view.
   * This stays the source of truth for hydration (each carries an opaqueHandle),
   * so all existing consumers keep reading it unchanged. */
  components: UIComponent[];
  /** Optional grouping of components into views (forms, wizards, docs, or extra
   * grids). Absent ⇒ a single implicit grid holding every component — so legacy
   * layouts and plain dashboards are unchanged. */
  views?: View[];
  /** Present when the dashboard has time-bound widgets: the default window the
   * time-range picker seeds from (derived from the generated widgets). */
  timeRange?: TimeRange;
  /**
   * Every dimension this dashboard can be re-scoped by, captured at generation
   * time from the widgets' TOOL INPUT SCHEMAS — page-level filters (accepted by
   * two or more widgets) and each widget's own. Parameter NAMES and their value
   * domains are public (a viewer must be able to pick one); which tool, and how
   * it is called, stays in the private manifest (§7.1).
   */
  filters?: FilterCatalogue;
}

/** The layout's views, defaulting a viewless (legacy/dashboard) layout to one
 * implicit grid. The back-compat shim: read code should go through this. */
export function viewsOf(layout: PublicLayoutSchema): View[] {
  return layout.views && layout.views.length > 0 ? layout.views : [{ id: "main", kind: "grid" }];
}

/** Group components by view, in view order. Components with no `viewId` fall to
 * the first view — so a legacy `components[]` renders as one grid. */
export function groupByView(
  layout: PublicLayoutSchema
): { view: View; components: UIComponent[] }[] {
  const views = viewsOf(layout);
  const firstId = views[0].id;
  return views.map((view) => ({
    view,
    components: layout.components.filter((c) => (c.viewId ?? firstId) === view.id),
  }));
}
