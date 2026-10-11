import { describe, expect, it, vi } from "vitest";
import { memoizeLru } from "./boundedMemo";

describe("memoizeLru", () => {
  it("N reads of one key run the load once, concurrent or not", async () => {
    const load = vi.fn(async (k: string) => `v-${k}`);
    const get = memoizeLru(load, 4);
    expect(await Promise.all([get("a"), get("a"), get("a")])).toEqual(["v-a", "v-a", "v-a"]);
    for (let i = 0; i < 10; i++) await get("a");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("caches a refusal (undefined) too", async () => {
    const load = vi.fn(async (_k: string): Promise<string | undefined> => undefined);
    const get = memoizeLru(load, 4);
    for (let i = 0; i < 5; i++) expect(await get("refused")).toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("is bounded: the least recently used key is evicted", async () => {
    const load = vi.fn(async (k: number) => k);
    const get = memoizeLru(load, 3);
    for (const k of [1, 2, 3]) await get(k);
    await get(1); // refresh 1: 2 is now the oldest
    await get(4); // evicts 2
    expect(get.size()).toBe(3);
    load.mockClear();
    await get(1);
    await get(3);
    await get(4);
    expect(load).not.toHaveBeenCalled();
    await get(2);
    expect(load).toHaveBeenCalledTimes(1);
    for (let k = 10; k < 1000; k++) await get(k);
    expect(get.size()).toBe(3);
  });

  it("does not cache a rejection", async () => {
    let n = 0;
    const get = memoizeLru(async () => {
      if (++n === 1) throw new Error("boom");
      return "ok";
    }, 2);
    await expect(get("k")).rejects.toThrow("boom");
    await new Promise((r) => setTimeout(r, 0));
    expect(await get("k")).toBe("ok");
  });
});
