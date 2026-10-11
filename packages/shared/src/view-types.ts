import type { MessageLike } from "@genui/i18n";

/**
 * The small display vocabulary the wire contract (`api.ts`) and the component catalogue still name:
 * hydration priority, a widget's open component type, a view kind, and a dashboard time window.
 *
 * These were the leaf types of the retired `PublicLayoutSchema` (6.3 E1 removed that model; the
 * frozen copy of it lives under `apps/server/app/store/migrations/legacy/`). Nothing here describes
 * a stored layout - a surface is a loom-ui `Experience` compiled to a `Blueprint`.
 */

export type HydrationPriority = "P0" | "P1" | "P2";

/** The built-in widget types every client renders. */
export type KnownComponentType =
  | "timeseries_chart"
  | "bar_chart"
  | "metric_card"
  | "data_table"
  | "status_card";

/**
 * A widget component type. The built-ins are suggested for autocomplete, but the type is OPEN - the
 * server-side widget registry (compose/catalogue.ts) is the source of truth.
 */
export type ComponentType = KnownComponentType | (string & {});

/** How a view arranges its components. */
export type ViewKind = "grid" | "form" | "wizard" | "doc" | "stack";

export interface GridPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A named section of a layout. */
export interface View {
  id: string;
  kind: ViewKind;
  title?: MessageLike;
}

/** A named relative window the time-range picker offers. */
export type TimeRangePreset = "24h" | "7d" | "30d" | "90d" | "12m";

/** A dashboard-level time window. A `preset` is a relative window resolved against "now" at
 * hydration; `from`/`to` are explicit ISO instants (custom). */
export interface TimeRange {
  preset?: TimeRangePreset;
  from?: string;
  to?: string;
}
