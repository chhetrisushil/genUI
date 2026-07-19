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

export interface PublicLayoutSchema {
  blueprintId: string;
  title: string;
  components: UIComponent[];
}
