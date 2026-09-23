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
  it("a localized value whose key IS its text comes back as the bare string", () => {
    // Not a loss: under genUI's key = text rule a bare string and this localized value are the same message.
    expect(
      toMessageLike(
        toLocalizedText({ kind: "localized", key: "Revenue", defaultMessage: "Revenue" })
      )
    ).toBe("Revenue");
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
