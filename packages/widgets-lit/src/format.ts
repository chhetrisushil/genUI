import {
  type LocaleContext,
  type SemanticFormat,
  formatSemantic,
  localeContextFrom,
} from "@genui/i18n";
import { formattingLocale } from "@genui/i18n/browser";

// ── Presenting numbers and times in the reader's language ────────────────────
//
// The widgets receive SEMANTIC values — 1234567.89 plus "this is USD" — and decide
// here how they look (localization PRD §5.5, §21, §42). Before this existed the
// chart helpers hardcoded English: "1.2M" (German writes "1,2 Mio."), "Mar 14"
// (from a literal month table), and a clock read off the BROWSER's timezone rather
// than the reader's. A German dashboard therefore showed English numbers however
// well its labels had been translated.

let cached: { locale: string; ctx: LocaleContext } | undefined;

/**
 * The current reader's context, rebuilt when the locale changes.
 *
 * Read live rather than injected because widgets re-render on locale change
 * without being reconstructed, so a value captured at construction would be stale.
 *
 * Keyed on the FORMATTING locale, not the catalogue's: a reader who asked for
 * German gets German numbers even where no German translation exists yet.
 */
export function localeCtx(): LocaleContext {
  const locale = formattingLocale();
  if (cached?.locale !== locale) cached = { locale, ctx: localeContextFrom(locale) };
  return cached.ctx;
}

/**
 * What a number that is not a number looks like.
 *
 * An em dash, not "∞" and not "Infinity". A KPI reading ∞ claims revenue was
 * infinite; a KPI reading — says the figure is missing, which is what actually
 * happened. Non-finite values should be stopped at the canonical-shape gate on
 * the server (they are, now) — this is the second line, so a value that gets
 * through some other way degrades to something honest instead of nonsense.
 */
const NOT_A_NUMBER = "—";

/** Render a measure at full precision — a KPI, a hovered value, a table cell. */
export function measure(value: number, format?: SemanticFormat): string {
  if (!Number.isFinite(value)) return NOT_A_NUMBER;
  return formatSemantic(value, format ?? { semanticType: "number" }, localeCtx());
}

/**
 * Render a value for an axis tick, where space is scarce.
 *
 * Compact notation is the locale's own: "1.2M", "1,2 Mio.", "120万". Currency and
 * percentage keep their style so an axis still says what it is measuring.
 */
export function tick(value: number, format?: SemanticFormat): string {
  if (!Number.isFinite(value)) return NOT_A_NUMBER;
  const base = format ?? { semanticType: "number" };
  return formatSemantic(
    value,
    { ...base, notation: "compact", maximumFractionDigits: 1 },
    localeCtx()
  );
}

/**
 * A time-axis label, at a resolution that suits the window being shown.
 *
 * Rendered in the reader's timezone: the same instant is a different clock time in
 * Boston and Berlin, and a chart that ignores that mislabels every point.
 */
export function timeTick(iso: string, spanMs: number): string {
  const ctx = localeCtx();
  const withinDays = spanMs <= 3 * 86_400_000;
  return formatSemantic(
    iso,
    withinDays
      ? { semanticType: "time", timeStyle: "short" }
      : { semanticType: "date", dateStyle: "medium" },
    ctx
  );
}
