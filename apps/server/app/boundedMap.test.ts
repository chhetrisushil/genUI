import { describe, expect, it } from "vitest";
import { BoundedMap } from "./boundedMap";

describe("BoundedMap", () => {
  it("evicts the oldest write once past the cap", () => {
    const m = new BoundedMap<string, number>(3);
    m.set("a", 1);
    m.set("b", 2);
    m.set("c", 3);
    m.set("d", 4);

    expect(m.size).toBe(3);
    expect(m.has("a")).toBe(false); // oldest, gone
    expect([m.get("b"), m.get("c"), m.get("d")]).toEqual([2, 3, 4]);
  });

  it("counts a re-write as recent, so a live entry is not evicted", () => {
    // The bug this guards: `Map.set` on an EXISTING key does not move it in iteration
    // order, so without the delete-then-set in `retain` the entry a caller is actively
    // updating would still be first in line for eviction.
    const m = new BoundedMap<string, number>(2);
    m.set("a", 1);
    m.set("b", 2);
    m.set("a", 10); // touch the older key
    m.set("c", 3); // forces one eviction

    expect(m.has("a")).toBe(true);
    expect(m.get("a")).toBe(10);
    expect(m.has("b")).toBe(false); // "b" is now the stale one
  });

  it("stays bounded no matter how much traffic runs through it", () => {
    // The property the callers actually depend on: an abandoned wizard, or an execution
    // that never settles, must not grow memory without limit.
    const m = new BoundedMap<number, number>(50);
    for (let i = 0; i < 10_000; i++) m.set(i, i);
    expect(m.size).toBe(50);
    expect(m.has(9_999)).toBe(true);
    expect(m.has(0)).toBe(false);
  });

  it("supports explicit delete — the happy path callers still take", () => {
    const m = new BoundedMap<string, number>(4);
    m.set("a", 1);
    expect(m.delete("a")).toBe(true);
    expect(m.delete("a")).toBe(false);
    expect(m.size).toBe(0);
  });

  it("refuses a nonsensical cap rather than silently holding nothing", () => {
    expect(() => new BoundedMap<string, number>(0)).toThrow(/max must be/);
  });
});
