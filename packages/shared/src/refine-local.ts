import type { CanonicalDataShape } from "./data.js";

// ── Deterministic sub-widget refinement (client-side, no LLM) ─────────────────
//
// A PROTOTYPE of one config-only sub-widget edit: hiding / restoring a table
// column. It is a display PROJECTION over already-hydrated data — no reshape
// re-run, no re-hydrate, no LLM — so it applies instantly and works offline.
//
// It is deliberately CONSERVATIVE: it fires only when the instruction names a
// hide/show verb, says "column", AND matches exactly ONE of the table's actual
// column names. Anything else returns null and the caller falls back to the LLM
// refine — matching genUI's existing "confident-or-fallback" deterministic path.
// Matching is against the widget's OWN column names (not generic English), which
// is both faster and more accurate than NLP for this tiny, known vocabulary.

const HIDE_VERB = /\b(remove|hide|drop|delete|take out|exclude|omit|without)\b/;
const SHOW_VERB = /\b(show|add back|bring back|restore|unhide|reveal|include)\b/;
const COLUMN_NOUN = /\bcolumns?\b/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface ColumnProjection {
  /** The new complete hidden-columns set for the widget's config. */
  hiddenColumns: string[];
  summary: string;
}

/**
 * Map an instruction to a table-column hide/show projection, or null if it isn't
 * a confident, unambiguous column edit.
 *
 * @param columns       the table's current column names (from hydrated data)
 * @param currentHidden columns already hidden (from the component's config)
 */
export function tryColumnProjection(
  instruction: string,
  columns: string[],
  currentHidden: string[] = []
): ColumnProjection | null {
  const instr = instruction.toLowerCase();
  const hide = HIDE_VERB.test(instr);
  const show = SHOW_VERB.test(instr);
  // Exactly one intent, and it must be about a column (disambiguates from a
  // whole-widget "remove", and from a data re-aggregation with no "column").
  if (hide === show) return null; // neither, or contradictory
  if (!COLUMN_NOUN.test(instr)) return null;

  // Match the instruction against the table's ACTUAL column names (word-bounded,
  // case-insensitive). Confident only when exactly one column matches.
  const matched = columns.filter((col) => {
    const c = col.toLowerCase().trim();
    return c.length > 0 && new RegExp(`\\b${escapeRegExp(c)}\\b`).test(instr);
  });
  if (matched.length !== 1) return null;
  const col = matched[0];

  if (hide) {
    if (currentHidden.includes(col)) return null; // already hidden — nothing to do
    return { hiddenColumns: [...currentHidden, col], summary: `Hid the "${col}" column.` };
  }
  // show
  if (!currentHidden.includes(col)) return null; // not hidden — nothing to do
  return {
    hiddenColumns: currentHidden.filter((h) => h !== col),
    summary: `Restored the "${col}" column.`,
  };
}

/**
 * Apply a widget's display config to its canonical data before rendering. Today
 * that's the table `hiddenColumns` projection (drop the named columns and their
 * cells); everything else passes through untouched. Pure — the underlying
 * hydrated data is never mutated, so removing a column needs no re-fetch.
 */
export function projectCanonicalData(
  data: CanonicalDataShape,
  config: Record<string, unknown> | undefined
): CanonicalDataShape {
  if (data.type !== "table") return data;
  const hidden = config?.hiddenColumns;
  if (!Array.isArray(hidden) || hidden.length === 0) return data;
  const hiddenSet = new Set(hidden.map((h) => String(h)));
  const keep: number[] = [];
  data.columns.forEach((c, i) => {
    if (!hiddenSet.has(c)) keep.push(i);
  });
  if (keep.length === data.columns.length) return data; // nothing hidden matched
  return {
    type: "table",
    columns: keep.map((i) => data.columns[i]),
    rows: data.rows.map((r) => keep.map((i) => r[i])),
  };
}
