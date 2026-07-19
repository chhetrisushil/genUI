// The widget catalogue: what the client can render, which CanonicalDataShape
// each widget consumes, and guidance for the layout composer LLM.

export interface CatalogueEntry {
  type: string;
  shape: string;
  goodFor: string;
  defaultSize: { w: number; h: number };
}

export const CATALOGUE: CatalogueEntry[] = [
  {
    type: "timeseries_chart",
    shape: `{ "type": "timeseries", "series": [ { "label": string, "unit"?: string, "axis"?: "left"|"right", "points": [ { "timestamp": ISO string, "value": number } ] } ] }`,
    goodFor:
      "trends over time; supports multiple series and a dual axis (set axis:'right' on a series with a different unit, e.g. revenue vs stock units)",
    defaultSize: { w: 8, h: 4 },
  },
  {
    type: "bar_chart",
    shape: `{ "type": "bars", "unit"?: string, "bars": [ { "label": string, "value": number } ] }`,
    goodFor: "categorical comparisons (revenue by region, units by category)",
    defaultSize: { w: 4, h: 4 },
  },
  {
    type: "metric_card",
    shape: `{ "type": "metric", "value": number, "unit"?: string, "label"?: string, "deltaPct"?: number }`,
    goodFor: "one headline number with an optional % delta vs previous period",
    defaultSize: { w: 3, h: 2 },
  },
  {
    type: "data_table",
    shape: `{ "type": "table", "columns": [string], "rows": [[string|number|null]] }`,
    goodFor: "ranked lists and detail rows (top products, low-stock items)",
    defaultSize: { w: 6, h: 4 },
  },
  {
    type: "status_card",
    shape: `{ "type": "status", "level": "ok"|"warning"|"critical", "headline": string, "detail"?: string }`,
    goodFor: "a judgement/alert derived from the data (stockout risk, anomaly callout)",
    defaultSize: { w: 3, h: 2 },
  },
];

export function catalogueDoc(): string {
  return CATALOGUE.map(
    (e) =>
      `- ${e.type} (default ${e.defaultSize.w}x${e.defaultSize.h}): ${e.goodFor}\n  reshape output MUST match: ${e.shape}`
  ).join("\n");
}

export const SHAPE_FOR_TYPE: Record<string, string> = {
  timeseries_chart: "timeseries",
  bar_chart: "bars",
  metric_card: "metric",
  data_table: "table",
  status_card: "status",
};
