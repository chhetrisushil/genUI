import { describe, expect, it } from "vitest";
import { compactObservation } from "./execute";

describe("compactObservation", () => {
  it("passes scalars and short arrays through verbatim (summary KPIs untouched)", () => {
    const summary = { revenue: 3_300_000, orders: 12_392, prevRevenue: 3_800_000 };
    expect(compactObservation(summary)).toEqual(summary);
    expect(compactObservation([1, 2, 3])).toEqual([1, 2, 3]);
    expect(compactObservation("EMEA")).toBe("EMEA");
  });

  it("caps a long array to head + tail with a _truncated marker", () => {
    const buckets = Array.from({ length: 200 }, (_, i) => ({ t: i, v: i * 10 }));
    const out = compactObservation({ buckets }) as { buckets: unknown[] };
    // 30 head + 1 marker + 5 tail = 36 entries.
    expect(out.buckets).toHaveLength(36);
    expect(out.buckets[0]).toEqual({ t: 0, v: 0 });
    expect(out.buckets[30]).toEqual({ _truncated: 200 - 30 - 5 });
    expect(out.buckets[35]).toEqual({ t: 199, v: 1990 }); // last item preserved
  });

  it("leaves an array exactly at the threshold intact", () => {
    const rows = Array.from({ length: 35 }, (_, i) => i); // 30 + 5, no truncation
    expect(compactObservation(rows)).toEqual(rows);
  });

  it("recurses into nested objects and arrays", () => {
    const nested = { regions: [{ name: "NA", series: Array.from({ length: 100 }, (_, i) => i) }] };
    const out = compactObservation(nested) as { regions: { series: unknown[] }[] };
    expect(out.regions[0].series).toHaveLength(36);
    expect(out.regions[0].series[30]).toEqual({ _truncated: 65 });
  });
});
