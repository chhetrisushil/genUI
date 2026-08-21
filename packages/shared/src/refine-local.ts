import { type CanonicalDataShape, columnLabel } from "./data.js";

// ── Deterministic sub-widget refinement (no LLM) ─────────────────────────────
//
// Config-only display PROJECTIONS over already-hydrated data: hide/show a table
// column, or hide/show a chart series. No reshape re-run, no re-hydrate, no LLM —
// they apply instantly and work when the model is unavailable.
//
// Matching is deliberately CONSERVATIVE and runs against the widget's OWN field
// names (columns / series labels), not generic English — faster and more accurate
// than NLP for this tiny, known vocabulary. It fires only on a hide/show verb, the
// right noun, and EXACTLY ONE matching name; anything else returns null and the
// caller falls back to the LLM refine.

const HIDE_VERB = /\b(remove|hide|drop|delete|take out|exclude|omit|without)\b/;
const SHOW_VERB = /\b(show|add back|bring back|restore|unhide|reveal|include)\b/;

/** The config keys these projections may write — the server whitelists inbound
 * deterministic edits to exactly these (display-only, never data/tools/security). */
export const DISPLAY_CONFIG_KEYS = ["hiddenColumns", "hiddenSeries"] as const;
export type DisplayConfigKey = (typeof DISPLAY_CONFIG_KEYS)[number];

export interface SubWidgetProjection {
  /** The config PATCH to merge onto the component (e.g. `{ hiddenColumns: [...] }`). */
  config: Record<string, unknown>;
  summary: string;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/**
 * The generic hide/show matcher: given the widget's field names and the noun that
 * scopes the edit ("column" / "series"), return the new hidden set + which name,
 * or null when it isn't a confident, unambiguous single match.
 */
function tryHideShow(
  instruction: string,
  names: string[],
  currentHidden: string[],
  noun: RegExp
): { hidden: string[]; name: string; restored: boolean } | null {
  const s = instruction.toLowerCase();
  const hide = HIDE_VERB.test(s);
  const show = SHOW_VERB.test(s);
  if (hide === show) return null; // neither or both → ambiguous
  if (!noun.test(s)) return null; // must name the KIND of thing (disambiguates)

  const matched = names.filter((n) => {
    const c = n.toLowerCase().trim();
    return c.length > 0 && new RegExp(`\\b${escapeRegExp(c)}\\b`).test(s);
  });
  if (matched.length !== 1) return null; // zero or several → not confident
  const name = matched[0];

  if (hide) {
    if (currentHidden.includes(name)) return null; // already hidden
    return { hidden: [...currentHidden, name], name, restored: false };
  }
  if (!currentHidden.includes(name)) return null; // not hidden — nothing to restore
  return { hidden: currentHidden.filter((h) => h !== name), name, restored: true };
}

const COLUMN_NOUN = /\bcolumns?\b/;
const SERIES_NOUN = /\b(series|lines?|plots?|traces?|bars?|categor(?:y|ies))\b/;

/**
 * Map an instruction to a config-only projection for a widget, given its hydrated
 * data and current config — or null to defer to the LLM. Dispatches on shape:
 * tables hide/show a COLUMN; time-series and bar charts hide/show a SERIES.
 */
export function trySubWidgetProjection(
  instruction: string,
  data: CanonicalDataShape,
  config: Record<string, unknown> | undefined
): SubWidgetProjection | null {
  if (data.type === "table") {
    const r = tryHideShow(
      instruction,
      data.columns.map(columnLabel),
      stringArray(config?.hiddenColumns),
      COLUMN_NOUN
    );
    if (!r) return null;
    return {
      config: { hiddenColumns: r.hidden },
      summary: `${r.restored ? "Restored" : "Hid"} the "${r.name}" column.`,
    };
  }
  if (data.type === "timeseries" || data.type === "bars") {
    const labels =
      data.type === "timeseries" ? data.series.map((s) => s.label) : data.bars.map((b) => b.label);
    const r = tryHideShow(instruction, labels, stringArray(config?.hiddenSeries), SERIES_NOUN);
    if (!r) return null;
    return {
      config: { hiddenSeries: r.hidden },
      summary: `${r.restored ? "Restored" : "Hid"} the "${r.name}" series.`,
    };
  }
  return null;
}

/**
 * Apply a widget's display config to its canonical data before rendering:
 *   - table `hiddenColumns` → drop those columns and their cells
 *   - timeseries/bars `hiddenSeries` → drop those series/bars by label
 * Pure — the underlying hydrated data is never mutated, so it needs no re-fetch.
 */
export function projectCanonicalData(
  data: CanonicalDataShape,
  config: Record<string, unknown> | undefined
): CanonicalDataShape {
  if (data.type === "table") {
    const hidden = new Set(stringArray(config?.hiddenColumns));
    if (hidden.size === 0) return data;
    const keep = data.columns
      .map((c, i) => [c, i] as const)
      .filter(([c]) => !hidden.has(columnLabel(c)));
    if (keep.length === data.columns.length) return data;
    return {
      type: "table",
      columns: keep.map(([c]) => c),
      rows: data.rows.map((r) => keep.map(([, i]) => r[i])),
    };
  }
  if (data.type === "timeseries") {
    const hidden = new Set(stringArray(config?.hiddenSeries));
    if (hidden.size === 0) return data;
    const series = data.series.filter((s) => !hidden.has(s.label));
    return series.length === data.series.length ? data : { type: "timeseries", series };
  }
  if (data.type === "bars") {
    const hidden = new Set(stringArray(config?.hiddenSeries));
    if (hidden.size === 0) return data;
    const bars = data.bars.filter((b) => !hidden.has(b.label));
    return bars.length === data.bars.length
      ? data
      : { type: "bars", ...(data.unit !== undefined && { unit: data.unit }), bars };
  }
  return data;
}
