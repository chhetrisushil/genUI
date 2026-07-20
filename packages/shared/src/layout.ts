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

/** Widget component types renderable by the client. */
export type ComponentType =
  | "timeseries_chart"
  | "bar_chart"
  | "metric_card"
  | "data_table"
  | "status_card";

export interface UIComponent {
  id: string;
  type: ComponentType;
  title?: string;
  /** WHAT = primary requested metric; WHY = supporting context (vision §2.1). */
  role?: "what" | "why";
  position: GridPosition;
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
  title: string;
  components: UIComponent[];
  /** Present when the dashboard has time-bound widgets: the default window the
   * time-range picker seeds from (derived from the generated widgets). */
  timeRange?: TimeRange;
}
