import { describe, expect, it } from "vitest";
import { orderKeyAfterAll, orderKeyBetween } from "./order-keys.js";

describe("the unsalted client order-key mint", () => {
  it("mints a key strictly between its bounds, and open bounds append / prepend", () => {
    expect(orderKeyBetween(null, null)).toBe("V");
    const k = orderKeyBetween("a", "c");
    expect(k > "a" && k < "c").toBe(true);
    const after = orderKeyBetween("V", null);
    expect(after > "V").toBe(true);
    const before = orderKeyBetween(null, "V");
    expect(before < "V").toBe(true);
  });

  it("descends a level when the bounds are adjacent", () => {
    const k = orderKeyBetween("a", "b");
    expect(k > "a" && k < "b").toBe(true);
    expect(k.length).toBeGreaterThan(1);
  });

  it("refuses an inverted or empty interval", () => {
    expect(() => orderKeyBetween("b", "a")).toThrow(/not < upper bound/);
    expect(() => orderKeyBetween("a", "a")).toThrow();
  });

  it("orderKeyAfterAll sorts after every sibling, whatever their order in the list", () => {
    const siblings = [{ order: "G" }, { order: "x" }, { order: "M" }];
    const k = orderKeyAfterAll(siblings);
    for (const s of siblings) expect(k > s.order).toBe(true);
    expect(orderKeyAfterAll([])).toBe(orderKeyBetween(null, null));
  });
});
