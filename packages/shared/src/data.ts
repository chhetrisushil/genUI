/**
 * Canonical Data Shapes (vision doc §7.2): the fixed vocabulary of data
 * payloads the server may return for a widget. Reshaping from raw backend
 * output to one of these shapes happens server-side only.
 *
 * Values here are SEMANTIC — the number 1234567.89 and a note that it is USD,
 * never the string "$1,234,567.89" (localization PRD §5.5, §21). Presentation is
 * decided at render time from the reader's locale, so one stored payload serves
 * every language. `format` carries that meaning; see @genui/i18n's SemanticFormat.
 */

import type { SemanticFormat } from "@genui/i18n";

export type { SemanticFormat, SemanticType } from "@genui/i18n";

export interface TimeseriesPoint {
  timestamp: string;
  value: number;
}

export interface TimeseriesSeries {
  label: string;
  /**
   * Legacy display suffix — a bare glyph like "$" or "%".
   *
   * Superseded by `format`, which says what the number MEANS instead of how it
   * looked to whoever produced it. Still read when `format` is absent, because
   * dashboards stored before this existed carry it and must keep rendering.
   */
  unit?: string;
  /** What this measure is, so the reader's locale can decide how it looks. */
  format?: SemanticFormat;
  /** Charts may render series against a secondary axis when units differ. */
  axis?: "left" | "right";
  points: TimeseriesPoint[];
}

/** A table column: its heading, and what its cells mean. */
export interface TableColumn {
  label: string;
  format?: SemanticFormat;
}

export type CanonicalDataShape =
  | { type: "timeseries"; series: TimeseriesSeries[] }
  | {
      type: "table";
      /**
       * Headings. Strings are the original form; a TableColumn additionally says
       * what the column's cells mean, so numbers and dates in the body localize.
       */
      columns: (string | TableColumn)[];
      rows: (string | number | null)[][];
    }
  | {
      type: "metric";
      value: number;
      unit?: string;
      format?: SemanticFormat;
      label?: string;
      deltaPct?: number | null;
    }
  | {
      type: "bars";
      unit?: string;
      format?: SemanticFormat;
      bars: { label: string; value: number }[];
    }
  | {
      type: "status";
      level: "ok" | "warning" | "critical";
      headline: string;
      detail?: string;
    };

export type CanonicalShapeType = CanonicalDataShape["type"];

/** A column's heading, whichever form it was stored in. */
export function columnLabel(column: string | TableColumn): string {
  return typeof column === "string" ? column : column.label;
}

/** A column's semantics, if it declared any. */
export function columnFormat(column: string | TableColumn): SemanticFormat | undefined {
  return typeof column === "string" ? undefined : column.format;
}

/**
 * Read a legacy `unit` string as semantics, so payloads stored before `format`
 * existed localize too.
 *
 * Three things are interpreted: the "$" and "%" glyphs, and an ISO 4217 currency
 * code such as "USD" (which is what the reshape layer actually emits for money).
 * Currency codes are checked against `Intl.supportedValuesOf("currency")` — the
 * platform's own ISO 4217 list — so this is a lookup rather than a guess, and
 * all-caps units that are NOT currencies ("MPH", "RPM", "PSI") correctly stay
 * plain suffixes.
 *
 * Anything else is left alone: guessing what "req/s" or "widgets" means would be
 * inventing data rather than reading it.
 */
export function formatFromUnit(unit: string | undefined): SemanticFormat | undefined {
  if (unit === undefined) return undefined;
  const trimmed = unit.trim();
  if (trimmed === "$") return { semanticType: "currency", currency: "USD" };
  if (trimmed === "%") return { semanticType: "percentage" };
  if (isCurrencyCode(trimmed)) return { semanticType: "currency", currency: trimmed };
  return undefined;
}

let currencyCodes: ReadonlySet<string> | undefined;

function isCurrencyCode(value: string): boolean {
  if (!/^[A-Z]{3}$/.test(value)) return false;
  if (currencyCodes === undefined) {
    try {
      currencyCodes = new Set(Intl.supportedValuesOf("currency"));
    } catch {
      // Older runtime with no supportedValuesOf: decline rather than guess.
      currencyCodes = new Set();
    }
  }
  return currencyCodes.has(value);
}

/** The semantics to render a value with: what it declared, else what its unit implied. */
export function effectiveFormat(
  format: SemanticFormat | undefined,
  unit: string | undefined
): SemanticFormat | undefined {
  return format ?? formatFromUnit(unit);
}
