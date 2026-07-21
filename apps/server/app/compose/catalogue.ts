import type { ViewKind } from "@genui/shared";

// ── The widget registry ──────────────────────────────────────────────────────
// The source of truth for what the client can render, which CanonicalDataShape
// each widget consumes, and guidance for the layout composer LLM. Widgets are
// REGISTERED (open set) rather than a closed union, so new output types can be
// added here without a shared-package change. The 5 built-ins register at load;
// SHAPE_FOR_TYPE and CATALOGUE are kept for existing importers.

export interface CatalogueEntry {
  type: string;
  /** The CanonicalDataShape discriminant this widget consumes ("timeseries", …). */
  canonicalShape: string;
  /** The exact shape spec shown to the composer LLM. */
  shape: string;
  goodFor: string;
  defaultSize: { w: number; h: number };
  /** View kinds this widget suits (advisory for the composer). Defaults to any. */
  viewKinds?: ViewKind[];
}

const REGISTRY = new Map<string, CatalogueEntry>();

/** type → CanonicalDataShape discriminant. Kept live for existing importers. */
export const SHAPE_FOR_TYPE: Record<string, string> = {};

/** Register a widget type. Call at module load so it's present before any plan
 * is validated. Idempotent (last registration for a type wins). */
export function registerWidget(entry: CatalogueEntry): void {
  REGISTRY.set(entry.type, entry);
  SHAPE_FOR_TYPE[entry.type] = entry.canonicalShape;
}

export function widgetEntry(type: string): CatalogueEntry | undefined {
  return REGISTRY.get(type);
}

/** Is this a registered widget type? Used to gate LLM-proposed component types. */
export function isKnownWidget(type: string): boolean {
  return REGISTRY.has(type);
}

export function knownWidgetTypes(): string[] {
  return [...REGISTRY.keys()];
}

export function defaultSizeFor(type: string): { w: number; h: number } {
  return REGISTRY.get(type)?.defaultSize ?? { w: 4, h: 3 };
}

export function allWidgets(): CatalogueEntry[] {
  return [...REGISTRY.values()];
}

// ── Built-in widgets ─────────────────────────────────────────────────────────
registerWidget({
  type: "timeseries_chart",
  canonicalShape: "timeseries",
  shape: `{ "type": "timeseries", "series": [ { "label": string, "unit"?: string, "axis"?: "left"|"right", "points": [ { "timestamp": ISO string, "value": number } ] } ] }`,
  goodFor:
    "trends over time; supports multiple series and a dual axis (set axis:'right' on a series with a different unit, e.g. revenue vs stock units)",
  defaultSize: { w: 8, h: 4 },
  viewKinds: ["grid", "stack", "doc"],
});
registerWidget({
  type: "bar_chart",
  canonicalShape: "bars",
  shape: `{ "type": "bars", "unit"?: string, "bars": [ { "label": string, "value": number } ] }`,
  goodFor: "categorical comparisons (revenue by region, units by category)",
  defaultSize: { w: 4, h: 4 },
  viewKinds: ["grid", "stack", "doc"],
});
registerWidget({
  type: "metric_card",
  canonicalShape: "metric",
  shape: `{ "type": "metric", "value": number, "unit"?: string, "label"?: string, "deltaPct"?: number }`,
  goodFor: "one headline number with an optional % delta vs previous period",
  defaultSize: { w: 3, h: 2 },
  viewKinds: ["grid", "stack", "doc"],
});
registerWidget({
  type: "data_table",
  canonicalShape: "table",
  shape: `{ "type": "table", "columns": [string], "rows": [[string|number|null]] }`,
  goodFor: "ranked lists and detail rows (top products, low-stock items)",
  defaultSize: { w: 6, h: 4 },
  viewKinds: ["grid", "stack", "doc"],
});
registerWidget({
  type: "status_card",
  canonicalShape: "status",
  shape: `{ "type": "status", "level": "ok"|"warning"|"critical", "headline": string, "detail"?: string }`,
  goodFor: "a judgement/alert derived from the data (stockout risk, anomaly callout)",
  defaultSize: { w: 3, h: 2 },
  viewKinds: ["grid", "stack", "doc"],
});

/** Back-compat array view of the registry (built-ins + any later registrations). */
export const CATALOGUE: CatalogueEntry[] = allWidgets();

export function catalogueDoc(): string {
  return allWidgets()
    .map(
      (e) =>
        `- ${e.type} (default ${e.defaultSize.w}x${e.defaultSize.h}): ${e.goodFor}\n  reshape output MUST match: ${e.shape}`
    )
    .join("\n");
}
