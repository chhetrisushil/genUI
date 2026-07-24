import { afterEach, describe, expect, it, vi } from "vitest";
import { memoizeRegions } from "./users";

describe("memoizeRegions", () => {
  afterEach(() => vi.useRealTimers());

  it("resolves once per user within the TTL, then re-resolves after it expires", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const resolve = async (id: string) => {
      calls++;
      return [`${id}-region`];
    };
    const cached = memoizeRegions(resolve, 5000);

    expect(await cached("alice")).toEqual(["alice-region"]);
    expect(await cached("alice")).toEqual(["alice-region"]);
    expect(calls).toBe(1); // second call served from cache

    vi.advanceTimersByTime(4999);
    await cached("alice");
    expect(calls).toBe(1); // still within TTL

    vi.advanceTimersByTime(2);
    await cached("alice");
    expect(calls).toBe(2); // TTL expired → re-resolved
  });

  it("caches per user independently", async () => {
    let calls = 0;
    const cached = memoizeRegions(async (id) => {
      calls++;
      return [id];
    }, 5000);
    await cached("alice");
    await cached("bob");
    await cached("alice");
    expect(calls).toBe(2); // one per distinct user
  });

  it("returns [] for an absent user without resolving or caching", async () => {
    let calls = 0;
    const cached = memoizeRegions(async () => {
      calls++;
      return ["x"];
    }, 5000);
    expect(await cached(undefined)).toEqual([]);
    expect(calls).toBe(0);
  });
});
