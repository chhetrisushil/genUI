import { describe, expect, it } from "vitest";
import { CanonicalDataShapeSchema } from "./validate";

// The gate between an LLM-authored reshape script and every widget that renders
// its output. What gets through here is what the client has to survive, so the
// cases below are the ones a script actually produces rather than the ones a
// schema author imagines.

const timeseries = (value: number) => ({
  type: "timeseries",
  series: [{ label: "Revenue", points: [{ timestamp: "2026-01-01T00:00:00Z", value }] }],
});

describe("CanonicalDataShapeSchema", () => {
  it("accepts the ordinary shapes", () => {
    expect(CanonicalDataShapeSchema.safeParse(timeseries(42)).success).toBe(true);
    expect(
      CanonicalDataShapeSchema.safeParse({ type: "metric", value: 0, unit: "USD" }).success
    ).toBe(true);
    expect(
      CanonicalDataShapeSchema.safeParse({
        type: "table",
        columns: ["A"],
        rows: [["x", 1, null]],
      }).success
    ).toBe(true);
  });

  // `z.number()` rejects NaN and ACCEPTS ±Infinity, which is the easiest
  // non-finite value for a reshape script to reach: `gross_cents / count` where
  // the count filtered down to zero. It used to pass this gate, get stored, and
  // become a chart's axis maximum — scaling every real value to nothing.
  describe("rejects a non-finite number wherever one can appear", () => {
    const bad = [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN];

    it.each(bad)("in a timeseries point (%s)", (value) => {
      expect(CanonicalDataShapeSchema.safeParse(timeseries(value)).success).toBe(false);
    });

    it.each(bad)("in a metric value (%s)", (value) => {
      expect(CanonicalDataShapeSchema.safeParse({ type: "metric", value }).success).toBe(false);
    });

    it.each(bad)("in a metric delta (%s)", (deltaPct) => {
      expect(
        CanonicalDataShapeSchema.safeParse({ type: "metric", value: 1, deltaPct }).success
      ).toBe(false);
    });

    it.each(bad)("in a bar value (%s)", (value) => {
      expect(
        CanonicalDataShapeSchema.safeParse({ type: "bars", bars: [{ label: "R", value }] }).success
      ).toBe(false);
    });

    it.each(bad)("in a table cell (%s)", (cell) => {
      expect(
        CanonicalDataShapeSchema.safeParse({ type: "table", columns: ["A"], rows: [[cell]] })
          .success
      ).toBe(false);
    });
  });

  // A null cell is MISSING DATA and entirely legitimate — the table renders it
  // as a blank. Only numbers that cannot be plotted are refused.
  it("still accepts a null table cell", () => {
    expect(
      CanonicalDataShapeSchema.safeParse({ type: "table", columns: ["A"], rows: [[null]] }).success
    ).toBe(true);
  });

  it("still accepts a null delta", () => {
    expect(
      CanonicalDataShapeSchema.safeParse({ type: "metric", value: 1, deltaPct: null }).success
    ).toBe(true);
  });

  // The message goes back to the model on the retry pass, so it has to name the
  // problem rather than just the path.
  it("says what was wrong with the number", () => {
    const parsed = CanonicalDataShapeSchema.safeParse(timeseries(Number.POSITIVE_INFINITY));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(JSON.stringify(parsed.error.issues)).toMatch(/finite/i);
    }
  });
});
