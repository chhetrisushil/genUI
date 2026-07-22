import { describe, expect, it } from "vitest";
import { deepEqual, stableStringify } from "./json.js";

describe("stableStringify / deepEqual", () => {
  it("is insensitive to object key order (the jsonb round-trip case)", () => {
    // A layout reloaded from Postgres jsonb comes back with reordered keys.
    const stored = { title: "T", components: [{ id: "a" }], timeRange: { preset: "30d" } };
    const reloaded = { title: "T", timeRange: { preset: "30d" }, components: [{ id: "a" }] };
    // A plain stringify (order-sensitive) spuriously differs...
    expect(JSON.stringify(stored)).not.toBe(JSON.stringify(reloaded));
    // ...but these are the same value.
    expect(stableStringify(stored)).toBe(stableStringify(reloaded));
    expect(deepEqual(stored, reloaded)).toBe(true);
  });

  it("sorts nested object keys too", () => {
    expect(deepEqual({ a: { y: 1, x: 2 } }, { a: { x: 2, y: 1 } })).toBe(true);
  });

  it("preserves array order (arrays are ordered)", () => {
    expect(deepEqual([1, 2, 3], [1, 2, 3])).toBe(true);
    expect(deepEqual([1, 2, 3], [3, 2, 1])).toBe(false);
  });

  it("detects genuine value differences (a real co-author change)", () => {
    expect(deepEqual({ w: 4 }, { w: 6 })).toBe(false);
    expect(deepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
  });

  it("handles primitives and null", () => {
    expect(deepEqual(null, null)).toBe(true);
    expect(deepEqual(1, 1)).toBe(true);
    expect(deepEqual("x", "y")).toBe(false);
  });
});
