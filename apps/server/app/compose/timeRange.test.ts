import { describe, expect, it } from "vitest";
import { deriveDefaultRange, presetForDays, resolveRange } from "./timeRange";

const nodes = (...paramSets: Record<string, unknown>[]) => paramSets.map((params) => ({ params }));

describe("deriveDefaultRange — default window from the manifest's time tokens", () => {
  it("picks the covering preset for a single window", () => {
    expect(deriveDefaultRange(nodes({ from: "$now-7d", to: "$now" }))).toEqual({ preset: "7d" });
  });
  it("covers the WIDEST window across widgets", () => {
    const m = nodes({ from: "$now-7d", to: "$now" }, { from: "$now-30d", to: "$now" });
    expect(deriveDefaultRange(m)).toEqual({ preset: "30d" });
  });
  it("maps weeks/hours and rounds up to the covering preset", () => {
    expect(deriveDefaultRange(nodes({ from: "$now-12w" }))).toEqual({ preset: "90d" }); // 84d → 90d
    expect(deriveDefaultRange(nodes({ from: "$now-6h" }))).toEqual({ preset: "24h" });
  });
  it("scans nested params", () => {
    expect(deriveDefaultRange(nodes({ range: { start: "$now-90d" } }))).toEqual({ preset: "90d" });
  });
  it("returns undefined when no widget is time-bound (⇒ no picker)", () => {
    expect(deriveDefaultRange(nodes({ low_stock_only: true }))).toBeUndefined();
  });
});

describe("presetForDays — smallest covering preset", () => {
  it("rounds up, never hiding data", () => {
    expect(presetForDays(1)).toBe("24h");
    expect(presetForDays(8)).toBe("30d");
    expect(presetForDays(200)).toBe("12m");
  });
});

describe("resolveRange — picker → ISO instants", () => {
  const now = new Date("2026-07-20T12:00:00Z");
  it("resolves a preset relative to now", () => {
    const r = resolveRange({ preset: "7d" }, now);
    expect(r?.toIso).toBe(now.toISOString());
    expect(r?.fromIso).toBe(new Date("2026-07-13T12:00:00Z").toISOString());
  });
  it("passes an explicit custom range through", () => {
    const r = resolveRange({ from: "2024-01-01T00:00:00Z", to: "2024-01-15T00:00:00Z" }, now);
    expect(r).toEqual({ fromIso: "2024-01-01T00:00:00Z", toIso: "2024-01-15T00:00:00Z" });
  });
  it("is undefined when empty", () => {
    expect(resolveRange(undefined, now)).toBeUndefined();
    expect(resolveRange({}, now)).toBeUndefined();
  });
});
