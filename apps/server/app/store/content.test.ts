import { type ContentStore, InMemoryContentStore, contentAddress } from "@loomwork/plugin-content";
import { describe, expect, it } from "vitest";
import { TieredContentStore } from "./content";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("TieredContentStore", () => {
  it("is memory-only until a durable backend is attached, then writes through and reads back on a miss", async () => {
    const durable = new InMemoryContentStore();
    const tier = new TieredContentStore();
    const ref = await tier.put(bytes("a"));
    expect(ref.__loomContent).toBe(contentAddress(bytes("a")));
    expect(await durable.get(ref)).toBeNull(); // nothing attached yet
    tier.attach(durable);
    const ref2 = await tier.put(bytes("b"));
    expect(await durable.get(ref2)).toEqual(bytes("b")); // write-through
    const cold = await durable.put(bytes("c")); // written by another process
    expect(await tier.get(cold)).toEqual(bytes("c")); // served from the backend on a miss
    expect(await tier.get({ __loomContent: "sha256:0000" })).toBeNull();
  });

  it("writes the durable tier first: a failing durable put rejects and leaves memory untouched", async () => {
    const failing: ContentStore = {
      put: async () => {
        throw new Error("db down");
      },
      get: async () => null,
      delete: async () => {},
    };
    const tier = new TieredContentStore();
    tier.attach(failing);
    await expect(tier.put(bytes("lost"))).rejects.toThrow("db down");
    expect(await tier.get({ __loomContent: contentAddress(bytes("lost")) })).toBeNull();
  });

  // The memory tier is a CACHE of the durable one: bounded (entries and bytes), least recently
  // used first out, so a long-lived server does not hold every Experience it ever read.
  describe("the memory tier is a bounded LRU while a durable backend is attached", () => {
    const counting = () => {
      const inner = new InMemoryContentStore();
      let gets = 0;
      const store: ContentStore = {
        put: (b) => inner.put(b),
        get: (r) => {
          gets += 1;
          return inner.get(r);
        },
        delete: (r) => inner.delete(r),
      };
      return { store, gets: () => gets };
    };

    it("evicts the least recently used entry past the entry cap; a read refreshes recency", async () => {
      const durable = counting();
      const tier = new TieredContentStore({ maxEntries: 2, maxBytes: 1_000_000 });
      tier.attach(durable.store);
      const a = await tier.put(bytes("a"));
      const b = await tier.put(bytes("b"));
      await tier.get(a); // a is now the most recent
      await tier.put(bytes("c")); // evicts b
      const before = durable.gets();
      expect(await tier.get(a)).toEqual(bytes("a"));
      expect(durable.gets()).toBe(before); // a: memory hit
      expect(await tier.get(b)).toEqual(bytes("b"));
      expect(durable.gets()).toBe(before + 1); // b: evicted, read back from the durable tier
      expect(tier.memoryStats().entries).toBeLessThanOrEqual(2);
    });

    it("evicts by byte budget, and never caches an item larger than the whole budget", async () => {
      const durable = counting();
      const tier = new TieredContentStore({ maxEntries: 100, maxBytes: 10 });
      tier.attach(durable.store);
      await tier.put(bytes("12345"));
      await tier.put(bytes("67890"));
      await tier.put(bytes("abcde")); // 15 bytes > 10: the oldest goes
      expect(tier.memoryStats().bytes).toBeLessThanOrEqual(10);
      const big = await tier.put(bytes("x".repeat(50)));
      expect(tier.memoryStats().bytes).toBeLessThanOrEqual(10);
      expect(await tier.get(big)).toEqual(bytes("x".repeat(50))); // still readable (durable)
      expect(tier.memoryStats().bytes).toBeLessThanOrEqual(10);
    });

    it("with NOTHING attached the memory tier is the store itself: it never evicts", async () => {
      const tier = new TieredContentStore({ maxEntries: 1, maxBytes: 1 });
      const a = await tier.put(bytes("aaaa"));
      const b = await tier.put(bytes("bbbb"));
      expect(await tier.get(a)).toEqual(bytes("aaaa"));
      expect(await tier.get(b)).toEqual(bytes("bbbb"));
    });
  });

  it("refuses bounds that are not positive integers", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new TieredContentStore({ maxEntries: bad })).toThrow(/maxEntries/);
      expect(() => new TieredContentStore({ maxBytes: bad })).toThrow(/maxBytes/);
    }
    expect(() => new TieredContentStore({ maxEntries: 1, maxBytes: 1 })).not.toThrow();
  });
});
