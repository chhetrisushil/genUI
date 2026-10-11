// Pure text formatters for the canonical data shapes — no React, no I/O, no ANSI.
// Originally adapted from the since-deleted renderer-terminal renderShape.ts so the TUI widgets share
// the exact numeric/sparkline vocabulary as the reference renderer, then layer
// color on top in the Ink components. Trivially unit-testable (see the .test.ts).

const SPARK_TICKS = "▁▂▃▄▅▆▇█";

/** A unicode sparkline for a series of values (min→max mapped across 8 ticks). */
export function sparkline(values: number[]): string {
  if (values.length === 0) return "—";
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  return values
    .map((v) => {
      const idx = Math.min(
        SPARK_TICKS.length - 1,
        Math.floor(((v - min) / span) * (SPARK_TICKS.length - 1))
      );
      return SPARK_TICKS[idx];
    })
    .join("");
}

/** Compact number formatting: 1.2k / 3.4M / 5.6B, else integer or 2dp. */
export function fmtNum(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

/** Pad/truncate a string to an exact width. */
export function pad(s: string, width: number): string {
  if (width <= 0) return "";
  return s.length >= width ? s.slice(0, width) : s.padEnd(width);
}

/** A single horizontal bar (filled/empty) scaled to `max` over `width` cells. */
export function bar(value: number, max: number, width: number): string {
  const filled = Math.max(0, Math.min(width, Math.round((Math.abs(value) / (max || 1)) * width)));
  return "█".repeat(filled) + "·".repeat(width - filled);
}

/** The max magnitude across bar values (never 0, so scaling is safe). */
export function barsMax(values: number[]): number {
  return Math.max(1, ...values.map((v) => Math.abs(v)));
}

/**
 * Fit table columns into `totalWidth`. Column widths are proportional to their
 * widest cell (header included), clamped to a min, and scaled down to fit. Returns
 * per-column widths; render cells with `pad(cell, widths[i])` joined by " │ ".
 */
export function fitColumns(
  columns: string[],
  rows: (string | number | null)[][],
  totalWidth: number,
  opts: { min?: number; sep?: number } = {}
): number[] {
  const min = opts.min ?? 3;
  const sep = opts.sep ?? 3; // " │ "
  const n = columns.length;
  if (n === 0) return [];
  const natural = columns.map((c, i) => {
    let w = String(c).length;
    for (const r of rows) {
      const cell = r[i];
      const len = cell === null || cell === undefined ? 1 : String(cell).length;
      if (len > w) w = len;
    }
    return Math.max(min, w);
  });
  const budget = totalWidth - sep * (n - 1);
  const naturalTotal = natural.reduce((a, b) => a + b, 0);
  if (budget <= 0) return natural.map(() => min);
  if (naturalTotal <= budget) return natural;
  // Scale down proportionally, keeping each column at least `min`.
  const scale = budget / naturalTotal;
  const scaled = natural.map((w) => Math.max(min, Math.floor(w * scale)));
  // Trim any overflow from the widest columns until we fit.
  let over = scaled.reduce((a, b) => a + b, 0) - budget;
  while (over > 0) {
    const widest = scaled.indexOf(Math.max(...scaled));
    if (scaled[widest]! <= min) break;
    scaled[widest]!--;
    over--;
  }
  return scaled;
}

/** Render a table cell for display (null → em dash). */
export function cellText(cell: string | number | null): string {
  return cell === null || cell === undefined ? "—" : String(cell);
}
