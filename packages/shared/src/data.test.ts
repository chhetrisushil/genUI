import { describe, expect, it } from "vitest";
import { columnFormat, columnLabel, effectiveFormat, formatFromUnit } from "./data.js";

describe("columns, in either form", () => {
  it("reads a heading whether it is a bare string or structured", () => {
    expect(columnLabel("Revenue")).toBe("Revenue");
    expect(columnLabel({ label: "Revenue" })).toBe("Revenue");
  });

  it("has semantics only when the column declared them", () => {
    expect(columnFormat("Revenue")).toBeUndefined();
    expect(columnFormat({ label: "Revenue", format: { semanticType: "currency" } })).toEqual({
      semanticType: "currency",
    });
  });
});

describe("reading a legacy unit as semantics", () => {
  it("recognises the two glyphs that were ever actually emitted", () => {
    expect(formatFromUnit("$")).toEqual({ semanticType: "currency", currency: "USD" });
    expect(formatFromUnit("%")).toEqual({ semanticType: "percentage" });
    expect(formatFromUnit(" % ")).toEqual({ semanticType: "percentage" });
  });

  it("recognises a real ISO 4217 code, which is what reshaping actually emits", () => {
    expect(formatFromUnit("USD")).toEqual({ semanticType: "currency", currency: "USD" });
    expect(formatFromUnit("EUR")).toEqual({ semanticType: "currency", currency: "EUR" });
  });

  it("does not mistake every three-letter unit for money", () => {
    // Checked against Intl's own ISO 4217 list rather than a shape heuristic, so
    // all-caps units that are not currencies stay plain suffixes.
    expect(formatFromUnit("MPH")).toBeUndefined();
    expect(formatFromUnit("RPM")).toBeUndefined();
    expect(formatFromUnit("PSI")).toBeUndefined();
  });

  it("declines to guess at anything else", () => {
    // "req/s" and "seats" are words someone wrote, not notation we can interpret;
    // inventing semantics for them would be inventing data.
    expect(formatFromUnit("req/s")).toBeUndefined();
    expect(formatFromUnit("seats")).toBeUndefined();
    expect(formatFromUnit("usd")).toBeUndefined();
    expect(formatFromUnit(undefined)).toBeUndefined();
  });
});

describe("effectiveFormat", () => {
  it("prefers what the payload declared", () => {
    expect(effectiveFormat({ semanticType: "integer" }, "$")).toEqual({
      semanticType: "integer",
    });
  });

  it("falls back to the legacy glyph, so old dashboards localize too", () => {
    expect(effectiveFormat(undefined, "$")).toEqual({
      semanticType: "currency",
      currency: "USD",
    });
  });

  it("is undefined when neither says anything", () => {
    expect(effectiveFormat(undefined, undefined)).toBeUndefined();
    expect(effectiveFormat(undefined, "widgets")).toBeUndefined();
  });
});
