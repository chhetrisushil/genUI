import { type CanonicalDataShape, projectCanonicalData } from "@genui/shared";

const CANONICAL = new Set(["table", "timeseries", "bars"]);

/**
 * `hiddenColumns` / `hiddenSeries` from a widget's props, applied to its served value; anything
 * else passes through untouched. The web frame and the TUI frame both call this before handing a
 * value to a renderer, so the display projection lives once.
 */
export function projectValue(value: unknown, props: Readonly<Record<string, unknown>>): unknown {
  if (typeof value !== "object" || value === null) return value;
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && CANONICAL.has(type)
    ? projectCanonicalData(value as CanonicalDataShape, props as Record<string, unknown>)
    : value;
}
