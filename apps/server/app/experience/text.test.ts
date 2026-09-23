import { describe, expect, it } from "vitest";
import { toLocalizedText, toMessageLike } from "./text";

describe("MessageLike ↔ LocalizedText", () => {
  it("a bare string is keyed by its own text (spec §4.4)", () => {
    expect(toLocalizedText("Revenue")).toEqual({ key: "Revenue", fallback: "Revenue" });
    expect(toMessageLike({ key: "Revenue", fallback: "Revenue" })).toBe("Revenue");
  });
  it("a localized value keeps its key", () => {
    const m = {
      kind: "localized" as const,
      key: "widget.revenue_30d",
      defaultMessage: "Revenue (30d)",
    };
    expect(toLocalizedText(m)).toEqual({ key: "widget.revenue_30d", fallback: "Revenue (30d)" });
    expect(toMessageLike({ key: "widget.revenue_30d", fallback: "Revenue (30d)" })).toEqual(m);
  });
  it("round-trips both forms", () => {
    for (const m of [
      "Stockout risk",
      { kind: "localized" as const, key: "k", defaultMessage: "T" },
    ]) {
      expect(toMessageLike(toLocalizedText(m))).toEqual(m);
    }
  });
});
