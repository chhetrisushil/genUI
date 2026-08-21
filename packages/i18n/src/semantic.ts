// ── Semantic values, and formatting them for a locale ────────────────────────
//
// A Blueprint stores what a number MEANS, never how it looks (PRD §5.5, §21):
//
//   value: 1234567.89                  not  "$1,234,567.89"
//   format: { semanticType: "currency", currency: "USD" }
//
// The distinction matters because presentation is a property of the READER and
// the value is a property of the DATA. One stored artifact then renders as
// "$1,234,567.89" for en-US and "1.234.567,89 $" for de-DE with no second copy
// of anything — the same argument that keeps translations out of the Blueprint.
//
// Note which half localizes. `currency: "USD"` stays USD in every locale: a German
// reader looking at American revenue is owed euro-style DIGIT GROUPING, not a
// currency conversion. PRD §24 draws that line — presentation localization is ours,
// data localization is the tool's, and confusing the two silently corrupts money.
//
// Everything here is built on Intl, so the locale data is the platform's rather
// than a table we maintain. Nothing throws: a malformed format degrades to a plain
// String(value) and reports itself (PRD §18, §50 — localization failures may cost
// language quality, never availability).

/** The semantic types a Blueprint value may declare (PRD §22). */
export type SemanticType =
  | "number"
  | "integer"
  | "decimal"
  | "currency"
  | "percentage"
  | "date"
  | "time"
  | "datetime"
  | "duration"
  | "unit"
  | "measurement"
  | "region"
  | "country"
  | "language";

export const SEMANTIC_TYPES: readonly SemanticType[] = [
  "number",
  "integer",
  "decimal",
  "currency",
  "percentage",
  "date",
  "time",
  "datetime",
  "duration",
  "unit",
  "measurement",
  "region",
  "country",
  "language",
];

export function isSemanticType(value: unknown): value is SemanticType {
  return typeof value === "string" && (SEMANTIC_TYPES as readonly string[]).includes(value);
}

/**
 * How to present a semantic value. Locale-independent by construction: every field
 * describes the VALUE (this is money, and the money is dollars), never the reader.
 */
export interface SemanticFormat {
  semanticType: SemanticType;
  /** ISO 4217, required for `currency`. The data's currency, not the reader's. */
  currency?: string;
  /** ECMA-402 sanctioned unit ("kilometer-per-hour", "byte"), for unit/measurement. */
  unit?: string;
  /** `compact` gives locale-correct short forms — "1.2M" in en, "1,2 Mio." in de. */
  notation?: "standard" | "compact";
  minimumFractionDigits?: number;
  maximumFractionDigits?: number;
  dateStyle?: "short" | "medium" | "long" | "full";
  timeStyle?: "short" | "medium" | "long" | "full";
}

/**
 * Everything about the READER that presentation depends on (PRD §23).
 *
 * Separate from the locale string because a locale alone cannot tell you which
 * timezone to render a timestamp in: two people both on `en-US` in Boston and Los
 * Angeles must see different clock times for the same instant.
 */
export interface LocaleContext {
  locale: string;
  language: string;
  region?: string;
  timezone: string;
  currency?: string;
  direction: "ltr" | "rtl";
  numberingSystem?: string;
}

/**
 * Build a full context from a locale tag, filling in what the environment knows.
 *
 * The timezone deliberately comes from the runtime rather than the locale: it is a
 * property of where the reader IS, and no language tag carries it.
 */
export function localeContextFrom(
  locale: string,
  overrides: Partial<LocaleContext> = {}
): LocaleContext {
  const parts = parseTag(locale);
  // Built field by field rather than by spreading `overrides` last: a caller that
  // passes an explicitly-undefined key (easy to produce from optional chaining)
  // would otherwise erase the computed default and leave `timezone: undefined`.
  const region = overrides.region ?? parts.region;
  const currency = overrides.currency;
  const numberingSystem = overrides.numberingSystem;
  return {
    locale: overrides.locale ?? locale,
    language: overrides.language ?? parts.language,
    ...(region !== undefined && { region }),
    timezone: overrides.timezone ?? systemTimezone(),
    direction: overrides.direction ?? (isRtlLanguage(parts.language) ? "rtl" : "ltr"),
    ...(currency !== undefined && { currency }),
    ...(numberingSystem !== undefined && { numberingSystem }),
  };
}

function parseTag(locale: string): { language: string; region?: string } {
  const segments = locale.split("-");
  const language = (segments[0] ?? "").toLowerCase();
  // The region is the first 2-letter (ISO 3166) or 3-digit (UN M49) subtag after
  // the language — skipping any script subtag, as in `zh-Hant-TW`.
  const region = segments.slice(1).find((s) => /^[A-Za-z]{2}$/.test(s) || /^[0-9]{3}$/.test(s));
  return { language, ...(region !== undefined && { region: region.toUpperCase() }) };
}

function systemTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/**
 * Written direction, from the platform where it knows and a short list where it
 * does not. Kept here as well as in the browser entry point so the server and the
 * TUI can reason about direction without importing a DOM module.
 */
const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur", "ps", "sd", "ug", "yi", "dv", "ckb"]);

export function isRtlLanguage(language: string): boolean {
  const base = language.split("-")[0]?.toLowerCase() ?? "";
  try {
    const locale = new Intl.Locale(base) as Intl.Locale & {
      getTextInfo?: () => { direction?: string };
      textInfo?: { direction?: string };
    };
    const info = locale.getTextInfo?.() ?? locale.textInfo;
    if (info?.direction !== undefined) return info.direction === "rtl";
  } catch {
    // Fall through to the table.
  }
  return RTL_LANGUAGES.has(base);
}

// ── Reporting ────────────────────────────────────────────────────────────────

/** A value that could not be formatted as asked. Reported, never thrown. */
export interface SemanticFormatIssue {
  reason: "invalid-format" | "invalid-value" | "unsupported";
  semanticType: SemanticType;
  locale: string;
  detail: string;
}

type IssueSink = (issue: SemanticFormatIssue) => void;

let onIssue: IssueSink | undefined;

/** Observe formatting failures (PRD §19 `localization.format_error`). */
export function onSemanticFormatIssue(sink: IssueSink | undefined): void {
  onIssue = sink;
}

function report(issue: SemanticFormatIssue): void {
  try {
    onIssue?.(issue);
  } catch {
    // An observer must never be able to break a render.
  }
}

// ── Formatting ───────────────────────────────────────────────────────────────

/** A value a semantic format can be applied to. */
export type SemanticValue = number | string | Date | null | undefined;

/**
 * Render `value` for `ctx` according to `format`.
 *
 * Total by construction — every failure path ends in a readable string. A dashboard
 * that shows an unstyled `1234567.89` is a cosmetic defect; one that throws inside a
 * widget takes the page down.
 */
export function formatSemantic(
  value: SemanticValue,
  format: SemanticFormat,
  ctx: LocaleContext
): string {
  if (value === null || value === undefined) return "";
  try {
    return formatOrThrow(value, format, ctx);
  } catch (err) {
    report({
      reason: "invalid-format",
      semanticType: format.semanticType,
      locale: ctx.locale,
      detail: err instanceof Error ? err.message : String(err),
    });
    return fallbackString(value);
  }
}

function fallbackString(value: SemanticValue): string {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  return String(value);
}

function formatOrThrow(value: SemanticValue, format: SemanticFormat, ctx: LocaleContext): string {
  switch (format.semanticType) {
    case "number":
    case "integer":
    case "decimal":
    case "currency":
    case "percentage":
    case "unit":
    case "measurement":
      return formatNumeric(asNumber(value, format, ctx), format, ctx);
    case "date":
    case "time":
    case "datetime":
      return formatTemporal(asDate(value, format, ctx), format, ctx);
    case "duration":
      return formatDuration(asNumber(value, format, ctx), ctx);
    case "region":
    case "country":
      return displayName(String(value).toUpperCase(), "region", ctx);
    case "language":
      return displayName(String(value), "language", ctx);
  }
}

function asNumber(value: SemanticValue, format: SemanticFormat, ctx: LocaleContext): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) {
    report({
      reason: "invalid-value",
      semanticType: format.semanticType,
      locale: ctx.locale,
      detail: `not a finite number: ${JSON.stringify(value)}`,
    });
    throw new TypeError("value is not a finite number");
  }
  return n;
}

function asDate(value: SemanticValue, format: SemanticFormat, ctx: LocaleContext): Date {
  const d =
    value instanceof Date ? value : new Date(typeof value === "number" ? value : String(value));
  if (Number.isNaN(d.getTime())) {
    report({
      reason: "invalid-value",
      semanticType: format.semanticType,
      locale: ctx.locale,
      detail: `not a date: ${JSON.stringify(value)}`,
    });
    throw new TypeError("value is not a date");
  }
  return d;
}

function formatNumeric(n: number, format: SemanticFormat, ctx: LocaleContext): string {
  // Percentages are stored as PERCENTAGE POINTS — 12.5 means 12.5%, matching how
  // `deltaPct` has always been carried and how a tool would naturally report one.
  // Intl multiplies by 100, so undo that here rather than asking every producer to
  // pre-divide and risking a silent 100x on the ones that forget.
  const value = format.semanticType === "percentage" ? n / 100 : n;
  return numberFormat(format, ctx).format(value);
}

function numberOptions(format: SemanticFormat, ctx: LocaleContext): Intl.NumberFormatOptions {
  const base: Intl.NumberFormatOptions = {};
  if (format.notation !== undefined) base.notation = format.notation;
  if (format.minimumFractionDigits !== undefined) {
    base.minimumFractionDigits = format.minimumFractionDigits;
  }
  if (format.maximumFractionDigits !== undefined) {
    base.maximumFractionDigits = format.maximumFractionDigits;
  }
  if (ctx.numberingSystem !== undefined) {
    (base as { numberingSystem?: string }).numberingSystem = ctx.numberingSystem;
  }

  switch (format.semanticType) {
    case "integer":
      return { ...base, maximumFractionDigits: format.maximumFractionDigits ?? 0 };
    case "currency": {
      // The data's currency; the reader's only when the data declined to say.
      const currency = format.currency ?? ctx.currency;
      if (currency === undefined) throw new TypeError("currency format without a currency code");
      return { ...base, style: "currency", currency };
    }
    case "percentage":
      // Intl's percent style defaults to ZERO fraction digits, which renders a
      // 12.5% delta as "13%" — precision silently dropped from every rate and
      // change figure in the product. Keep two unless the caller is explicit.
      return {
        ...base,
        style: "percent",
        maximumFractionDigits: format.maximumFractionDigits ?? 2,
      };
    case "unit":
    case "measurement": {
      if (format.unit === undefined) throw new TypeError("unit format without a unit");
      return { ...base, style: "unit", unit: format.unit, unitDisplay: "short" };
    }
    default:
      return base;
  }
}

function formatTemporal(d: Date, format: SemanticFormat, ctx: LocaleContext): string {
  return dateFormat(format, ctx).format(d);
}

function dateOptions(format: SemanticFormat, ctx: LocaleContext): Intl.DateTimeFormatOptions {
  const tz = { timeZone: ctx.timezone };
  switch (format.semanticType) {
    case "date":
      return { ...tz, dateStyle: format.dateStyle ?? "medium" };
    case "time":
      return { ...tz, timeStyle: format.timeStyle ?? "short" };
    default:
      return {
        ...tz,
        dateStyle: format.dateStyle ?? "medium",
        timeStyle: format.timeStyle ?? "short",
      };
  }
}

/**
 * A span of time, given in MILLISECONDS (the JS convention, and the same unit the
 * difference of two timestamps already produces).
 *
 * `Intl.DurationFormat` is too new to rely on, so this composes the largest two
 * units through `Intl.NumberFormat`'s unit style — which is still fully localized,
 * and degrades to hours/minutes rather than to an English word list.
 */
function formatDuration(ms: number, ctx: LocaleContext): string {
  const abs = Math.abs(ms);
  const units: { unit: string; ms: number }[] = [
    { unit: "day", ms: 86_400_000 },
    { unit: "hour", ms: 3_600_000 },
    { unit: "minute", ms: 60_000 },
    { unit: "second", ms: 1_000 },
  ];
  const primary = units.find((u) => abs >= u.ms) ?? units[units.length - 1];
  const whole = Math.trunc(abs / primary.ms);
  const remainderMs = abs - whole * primary.ms;
  const next = units[units.indexOf(primary) + 1];

  const sign = ms < 0 ? "-" : "";
  const head = unitFormat(primary.unit, ctx).format(whole);
  if (next === undefined || remainderMs < next.ms) return sign + head;
  const tail = unitFormat(next.unit, ctx).format(Math.trunc(remainderMs / next.ms));
  return sign + listFormat(ctx).format([head, tail]);
}

function displayName(code: string, of: "region" | "language", ctx: LocaleContext): string {
  const names = displayNames(of, ctx);
  // `of` may legitimately have no name for a code; showing the code beats showing
  // nothing, and it is what the data said.
  return names?.of(code) ?? code;
}

// ── Memoized Intl instances ──────────────────────────────────────────────────
//
// Constructing an Intl formatter is expensive relative to using one, and a table
// with 500 numeric cells would otherwise build 500 of them.

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();
const unitFormats = new Map<string, Intl.NumberFormat>();
const listFormats = new Map<string, Intl.ListFormat>();
const displayNameCache = new Map<string, Intl.DisplayNames | undefined>();

function numberFormat(format: SemanticFormat, ctx: LocaleContext): Intl.NumberFormat {
  const options = numberOptions(format, ctx);
  const key = `${ctx.locale}|${JSON.stringify(options)}`;
  let f = numberFormats.get(key);
  if (f === undefined) {
    f = new Intl.NumberFormat(ctx.locale, options);
    numberFormats.set(key, f);
  }
  return f;
}

function dateFormat(format: SemanticFormat, ctx: LocaleContext): Intl.DateTimeFormat {
  const options = dateOptions(format, ctx);
  const key = `${ctx.locale}|${JSON.stringify(options)}`;
  let f = dateFormats.get(key);
  if (f === undefined) {
    f = new Intl.DateTimeFormat(ctx.locale, options);
    dateFormats.set(key, f);
  }
  return f;
}

function unitFormat(unit: string, ctx: LocaleContext): Intl.NumberFormat {
  const key = `${ctx.locale}|${unit}`;
  let f = unitFormats.get(key);
  if (f === undefined) {
    f = new Intl.NumberFormat(ctx.locale, { style: "unit", unit, unitDisplay: "short" });
    unitFormats.set(key, f);
  }
  return f;
}

function listFormat(ctx: LocaleContext): Intl.ListFormat {
  let f = listFormats.get(ctx.locale);
  if (f === undefined) {
    f = new Intl.ListFormat(ctx.locale, { style: "narrow", type: "unit" });
    listFormats.set(ctx.locale, f);
  }
  return f;
}

function displayNames(
  of: "region" | "language",
  ctx: LocaleContext
): Intl.DisplayNames | undefined {
  const key = `${ctx.locale}|${of}`;
  if (displayNameCache.has(key)) return displayNameCache.get(key);
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames([ctx.locale], { type: of, fallback: "code" });
  } catch {
    names = undefined;
  }
  displayNameCache.set(key, names);
  return names;
}
