import { t } from "@genui/i18n/browser";
import { type CanonicalDataShape, columnLabel, effectiveFormat } from "@genui/shared";
import { measure } from "./format.js";

// ── What a chart says to someone who cannot see it ───────────────────────────
//
// PRD §41. A chart is an <svg> full of coordinates: to a screen reader it is
// nothing at all. Before this, every data widget in genUI had exactly zero ARIA,
// so a dashboard was unreadable without sight regardless of how well its titles
// were translated.
//
// Two things have to be true at once, which is why this lives with the widgets
// rather than in a template somewhere:
//
//   the description must be LOCALIZED — it is prose, and prose is the thing this
//   whole subsystem exists to translate
//
//   the numbers inside it must be FORMATTED for the reader — a description
//   saying "1234567.89" is worse than the chart it describes
//
// So every string here goes through `t()` with ICU parameters (extractable, and
// a translator can reorder the clauses, which matters — the English order does
// not survive translation) and every value through `measure()`.
//
// Deliberately descriptive rather than exhaustive. "Line chart, 2 series, Jan to
// Mar" orients someone; reading 90 data points aloud does not. The underlying
// table is the accessible form of the DATA, and a table widget already exposes
// one natively.

/** A one-line accessible description of a widget's content. */
export function describeShape(shape: CanonicalDataShape | undefined, title: string): string {
  if (shape === undefined) return title;
  switch (shape.type) {
    case "metric": {
      const value = measure(shape.value, effectiveFormat(shape.format, shape.unit));
      const delta = shape.deltaPct;
      if (delta === null || delta === undefined) {
        return t("{title}: {value}", { title, value });
      }
      const change = measure(Math.abs(delta), {
        semanticType: "percentage",
        maximumFractionDigits: 1,
      });
      return delta >= 0
        ? t("{title}: {value}, up {change}", { title, value, change })
        : t("{title}: {value}, down {change}", { title, value, change });
    }
    case "timeseries": {
      const labels = shape.series.map((s) => s.label).join(", ");
      const points = shape.series[0]?.points ?? [];
      const from = timeLabel(points[0]?.timestamp);
      const to = timeLabel(points[points.length - 1]?.timestamp);
      // Two WHOLE messages rather than a stem plus an appended clause. English
      // tolerates "…: A, B from X to Y"; most languages put the time span
      // somewhere else in the sentence, and a translator can only move it if the
      // whole sentence is one string.
      return from !== "" && to !== ""
        ? t(
            "{title}: line chart with {n, plural, one {# series} other {# series}} ({labels}), {from} to {to}",
            { title, n: shape.series.length, labels, from, to }
          )
        : t("{title}: line chart with {n, plural, one {# series} other {# series}} ({labels})", {
            title,
            n: shape.series.length,
            labels,
          });
    }
    case "bars": {
      const highest = shape.bars.reduce(
        (best, b) => (best === undefined || b.value > best.value ? b : best),
        undefined as { label: string; value: number } | undefined
      );
      const format = effectiveFormat(shape.format, shape.unit);
      return highest === undefined
        ? t("{title}: bar chart, no data", { title })
        : t(
            "{title}: bar chart with {n, plural, one {# bar} other {# bars}}, highest {label} at {value}",
            {
              title,
              n: shape.bars.length,
              label: highest.label,
              value: measure(highest.value, format),
            }
          );
    }
    case "table": {
      if (shape.rows.length === 0) return t("{title}: table, no rows", { title });
      return t(
        "{title}: table of {rows, plural, one {# row} other {# rows}} and {cols, plural, one {# column} other {# columns}}: {columns}",
        {
          title,
          rows: shape.rows.length,
          cols: shape.columns.length,
          columns: shape.columns.map(columnLabel).join(", "),
        }
      );
    }
    case "status": {
      const level =
        shape.level === "ok"
          ? t("healthy")
          : shape.level === "warning"
            ? t("needs attention")
            : t("critical");
      return shape.detail === undefined
        ? t("{title}: {level}. {headline}", { title, level, headline: shape.headline })
        : t("{title}: {level}. {headline}. {detail}", {
            title,
            level,
            headline: shape.headline,
            detail: shape.detail,
          });
    }
  }
}

function timeLabel(iso: string | undefined): string {
  if (iso === undefined) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

// ── The states a widget can be in ────────────────────────────────────────────
//
// §41 lists empty, error, loading and status messages as things that must be
// localizable. They are also the strings most often left in English, because
// they are the ones nobody looks at while the happy path works.

export function emptyStateText(): string {
  return t("No data");
}

export function loadingStateText(title: string): string {
  return t("Loading {title}", { title });
}

export function errorStateText(title: string): string {
  return t("{title} could not be loaded", { title });
}
