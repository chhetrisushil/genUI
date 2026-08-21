import { messageOf } from "@genui/i18n";
import type { LayoutOp, PublicLayoutSchema, UIComponent } from "@genui/shared";

// ── Deterministic (no-LLM) refine ────────────────────────────────────────────
// Many refine instructions are mechanical — resize, move, remove, rename,
// re-prioritize a widget. These map to the same layout ops the visual editor
// emits, so we can apply them WITHOUT an LLM call. tryDeterministicRefine
// returns ops + a human summary when it is CONFIDENT; otherwise null, and the
// caller falls back to the LLM refine flow. Conservative by design: anything
// that adds widgets, changes data/filters, or is ambiguous → null.

export interface DeterministicRefine {
  ops: LayoutOp[];
  summary: string;
}

const TYPE_WORDS: Record<string, string[]> = {
  timeseries_chart: ["chart", "graph", "trend", "line", "timeseries", "time series"],
  bar_chart: ["bar", "bars", "bar chart"],
  metric_card: ["metric", "card", "number", "kpi", "stat"],
  data_table: ["table", "list", "grid"],
  status_card: ["status", "alert", "badge", "callout"],
};

/** Score how well a component matches the instruction's target phrase. */
function matchComponent(components: UIComponent[], instruction: string): UIComponent | null {
  const words = instruction
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const wordSet = new Set(words);
  let best: UIComponent | null = null;
  let bestScore = 0;
  for (const c of components) {
    const titleWords = messageOf(c.title ?? c.id)
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 2);
    let score = titleWords.reduce((n, w) => (wordSet.has(w) ? n + 2 : n), 0);
    // A widget-type keyword ("chart", "table") is a weak signal.
    if ((TYPE_WORDS[c.type] ?? []).some((kw) => instruction.toLowerCase().includes(kw))) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  // If exactly one component and the instruction clearly targets "it/this", accept.
  if (
    best === null &&
    components.length === 1 &&
    /\b(it|this|that|the widget|the chart|the table)\b/.test(instruction.toLowerCase())
  ) {
    return components[0];
  }
  return bestScore >= 2 ? best : null;
}

// ── Sub-widget intelligence gate ─────────────────────────────────────────────
// A mechanical verb ("remove", "make it bigger", "move") is a WHOLE-WIDGET op
// only when it targets the widget itself. When the user is editing a widget's
// INTERNALS — a table column, a chart series/metric, an axis, a legend, table
// rows — the instruction must go to the LLM (which rewrites that widget's data
// mapping / config), NOT delete or resize the entire widget. Without this gate,
// "remove the revenue column from the table" deletes the whole table. The gate
// keeps the deterministic path confined to true widget-level layout edits.

/** Unambiguous "part of a widget" nouns — their presence alone means an internal edit. */
const WIDGET_PART =
  /\b(columns?|fields?|series|ax[ei]s|legends?|grid ?lines?|slices?|segments?|data ?points?|rows?|ticks?|dimensions?)\b/;
/** Nouns that are a widget part only when scoped to a container (a "metric" can
 * be a whole widget OR one series of a chart; "bar"/"line" likewise). */
const PART_LIKE = /\b(metrics?|lines?|bars?|categor(?:y|ies)|values?|labels?)\b/;
/** Container widgets whose contents can be edited (vs. the whole surface). */
const CONTAINER = /\b(table|chart|graph|plot|time ?series|histogram|heatmap|list|breakdown)\b/;

function targetsWidgetInternals(instr: string): boolean {
  // An unambiguous widget-part noun ⇒ always an internal edit.
  if (WIDGET_PART.test(instr)) return true;
  if (!CONTAINER.test(instr)) return false;
  // "remove/exclude X from <container>" — pruning a widget's contents. Excludes
  // "from the dashboard/view", which means removing the whole widget.
  const removeFromContainer =
    /\b(remove|delete|drop|take out|exclude|omit|strip|without)\b/.test(instr) &&
    /\b(from|out of)\b/.test(instr) &&
    !/\b(from|out of)\s+(the\s+)?(view|dashboard|canvas|page|screen|layout|board|report)\b/.test(
      instr
    );
  // A part-like noun tied to a container ("the units metric in the chart").
  const partInContainer = PART_LIKE.test(instr) && /\b(from|in|on|within|of|out of)\b/.test(instr);
  return removeFromContainer || partInContainer;
}

/** Detect instructions that change DATA/content (the LLM's job) rather than
 * pure layout. Deliberately conservative: matches explicit add/filter/grouping
 * phrasing, NOT bare domain words like "region" that may just be a widget name. */
function looksLikeDataOrAddChange(instr: string): boolean {
  return (
    /\b(add|create|insert|append|include|show me|also show|display)\b/.test(instr) ||
    /\bfilter\b|\b(only|just|for|in)\s+(the\s+)?(na|emea|apac|latam)\b|\b(na|emea|apac|latam)\s+only\b/.test(
      instr
    ) ||
    /\b(by|per|split by|group by|broken down by|grouped by)\s+(region|category|product|warehouse|week|day|month)\b/.test(
      instr
    ) ||
    /\blast\s+(week|month|day|year|quarter|\d)|\b(this|previous)\s+(week|month|quarter|year)\b/.test(
      instr
    ) ||
    /\b(compare|forecast|instead of|swap)\b|\bchange\b.*\bto a\b/.test(instr)
  );
}

const MAX_ROW = 60;

export function tryDeterministicRefine(
  layout: PublicLayoutSchema,
  instruction: string,
  /** A widget the user clicked as context — the default target for mechanical
   * ops, so "make it bigger" / "remove this" resolve without naming it. */
  targetComponentId?: string
): DeterministicRefine | null {
  const instr = instruction.trim().toLowerCase();
  if (instr.length === 0) return null;
  // Questions ("why is revenue down", "what changed") are analysis → LLM.
  if (
    /^(why|what|how|which|explain|tell me|describe|analy[sz]e|is |are |can you (tell|explain))/.test(
      instr
    )
  ) {
    return null;
  }
  // Data/content/add changes are the LLM's job.
  if (looksLikeDataOrAddChange(instr)) return null;
  // Sub-widget edits (a column, series/metric, axis, legend, row) are the LLM's
  // job too — a deterministic op here would wrongly delete or resize the WHOLE
  // widget instead of changing its internals.
  if (targetsWidgetInternals(instr)) return null;

  const components = layout.components;
  const preferred = targetComponentId
    ? (components.find((c) => c.id === targetComponentId) ?? null)
    : null;
  // With an explicit clicked widget, it is the target for mechanical ops unless
  // the instruction clearly names a different one.
  const pick = (i: string): UIComponent | null => matchComponent(components, i) ?? preferred;

  // ── REMOVE ──────────────────────────────────────────────────────────────
  // NB: "hide" is deliberately NOT here. Removing a widget also prunes its data
  // binding (a destructive, irreversible op), and "hide" reads as reversible
  // visibility. Route it to the LLM instead of silently deleting.
  if (/\b(remove|delete|drop|get rid of|take out)\b/.test(instr)) {
    const target = pick(instr);
    if (!target) return null;
    return {
      ops: [{ op: "remove", componentId: target.id }],
      summary: `Removed "${target.title ?? target.id}".`,
    };
  }

  // ── RENAME ──────────────────────────────────────────────────────────────
  const renameM = /(?:rename|call|title|relabel)\b.*?\bto\s+["“]?(.+?)["”]?$/.exec(
    instruction.trim()
  );
  if (renameM && /\b(rename|title|relabel|call)\b/.test(instr)) {
    const target = matchComponent(components, instr.replace(/\bto\s+.*$/, "")) ?? preferred;
    const newTitle = renameM[1].trim().replace(/["“”]/g, "");
    if (!target || newTitle.length === 0 || newTitle.length > 80) return null;
    return {
      ops: [{ op: "configure", componentId: target.id, config: {}, title: newTitle }],
      summary: `Renamed "${target.title ?? target.id}" to "${newTitle}".`,
    };
  }

  // ── PRIORITY ────────────────────────────────────────────────────────────
  if (/\b(load|prioriti[sz]e|priority|lazy|eager)\b/.test(instr)) {
    const target = pick(instr);
    if (!target) return null;
    const priority = /\b(first|immediately|eager|eagerly|now|upfront|p0)\b/.test(instr)
      ? "P0"
      : /\blazil?y?\b|\b(last|defer|deferred|later|p2)\b|on scroll/.test(instr)
        ? "P2"
        : null;
    if (!priority) return null;
    return {
      ops: [{ op: "configure", componentId: target.id, config: {}, priority }],
      summary: `Set "${target.title ?? target.id}" to load ${priority === "P0" ? "immediately" : "lazily"}.`,
    };
  }

  // ── RESIZE ──────────────────────────────────────────────────────────────
  const bigger = /\b(bigger|larger|enlarge|expand|grow|wider|taller)\b/.test(instr);
  const smaller = /\b(smaller|shrink|narrower|shorter|reduce|tinier)\b/.test(instr);
  const fullWidth =
    /\b(full[- ]?width|full width|across|span the (page|width|row)|whole (row|width))\b/.test(
      instr
    );
  if (bigger || smaller || fullWidth) {
    const target = pick(instr);
    if (!target) return null;
    const p = { ...target.position };
    if (fullWidth) {
      p.x = 0;
      p.w = 12;
    } else {
      const wOnly = /\b(wider|narrower)\b/.test(instr);
      const hOnly = /\b(taller|shorter)\b/.test(instr);
      const dw = bigger ? 2 : -2;
      const dh = bigger ? 1 : -1;
      if (!hOnly) p.w = clamp(p.w + dw, 2, 12 - p.x);
      if (!wOnly) p.h = clamp(p.h + dh, 2, 10);
    }
    if (p.w === target.position.w && p.h === target.position.h && p.x === target.position.x)
      return null;
    return {
      ops: [{ op: "resize", componentId: target.id, x: p.x, y: p.y, w: p.w, h: p.h }],
      summary: `Made "${target.title ?? target.id}" ${fullWidth ? "full-width" : bigger ? "larger" : "smaller"}.`,
    };
  }

  // ── MOVE ────────────────────────────────────────────────────────────────
  // Require an explicit reposition verb — bare "up/down/top" also appear in
  // analytical phrasing ("why is revenue down"), which must go to the LLM.
  if (/\b(move|place|put|shift|reposition|relocate|send|drag|bring)\b/.test(instr)) {
    const target = pick(instr);
    if (!target) return null;
    const p = { ...target.position };
    if (/\btop\b/.test(instr)) p.y = 0;
    else if (/\bbottom\b/.test(instr))
      p.y = Math.min(MAX_ROW, Math.max(0, ...components.map((c) => c.position.y + c.position.h)));
    else if (/\bup\b/.test(instr)) p.y = Math.max(0, p.y - 2);
    else if (/\bdown\b/.test(instr)) p.y = p.y + 2;
    else if (/\bleft\b/.test(instr)) p.x = Math.max(0, p.x - 3);
    else if (/\bright\b/.test(instr)) p.x = Math.min(12 - p.w, p.x + 3);
    else return null;
    if (p.x === target.position.x && p.y === target.position.y) return null;
    return {
      ops: [{ op: "move", componentId: target.id, x: p.x, y: p.y }],
      summary: `Moved "${target.title ?? target.id}".`,
    };
  }

  return null;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}
