import { type ContentStore, InMemoryContentStore, contentAddress } from "@loom/plugin-content";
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
});
