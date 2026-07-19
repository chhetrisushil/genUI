/**
 * Canonical Data Shapes (vision doc §7.2): the fixed vocabulary of data
 * payloads the server may return for a widget. Reshaping from raw backend
 * output to one of these shapes happens server-side only.
 */

export interface TimeseriesPoint {
  timestamp: string;
  value: number;
}

export interface TimeseriesSeries {
  label: string;
  unit?: string;
  /** Charts may render series against a secondary axis when units differ. */
  axis?: "left" | "right";
  points: TimeseriesPoint[];
}

export type CanonicalDataShape =
  | { type: "timeseries"; series: TimeseriesSeries[] }
  | { type: "table"; columns: string[]; rows: (string | number | null)[][] }
  | {
      type: "metric";
      value: number;
      unit?: string;
      label?: string;
      deltaPct?: number | null;
    }
  | { type: "bars"; unit?: string; bars: { label: string; value: number }[] }
  | {
      type: "status";
      level: "ok" | "warning" | "critical";
      headline: string;
      detail?: string;
    };

export type CanonicalShapeType = CanonicalDataShape["type"];
