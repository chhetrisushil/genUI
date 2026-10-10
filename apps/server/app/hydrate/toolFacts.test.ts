import { describe, expect, it, vi } from "vitest";
import { createToolFacts } from "./toolFacts";

const tool = (name: string) => ({
  name,
  description: "",
  inputSchema: { type: "object", properties: {} },
});

describe("createToolFacts", () => {
  it("yields the context resolver and the content-ref table from ONE listing", async () => {
    const list = vi.fn(async () => [tool("a.b")]);
    const read = createToolFacts(list as never);
    const facts = await read();
    expect(Object.keys(facts).sort()).toEqual(["contentRefArgs", "toolContext"]);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("two facts from one read cannot straddle a memo expiry", async () => {
    let t = 0;
    let n = 0;
    const list = vi.fn(async () => [tool(`gen${++n}`)]);
    const read = createToolFacts(list as never, { ttlMs: 5, now: () => t });
    const first = await read();
    t = 100; // expired: a SECOND read would relist
    const second = await read();
    expect(list).toHaveBeenCalledTimes(2);
    // each snapshot is internally consistent: it came from exactly one listing
    expect(first.toolContext("gen1")).toBeDefined();
    expect(first.toolContext("gen2")).toBeUndefined();
    expect(second.toolContext("gen2")).toBeDefined();
  });

  it("memoises within the ttl (one listing for repeated reads)", async () => {
    const list = vi.fn(async () => [tool("a")]);
    const read = createToolFacts(list as never, { ttlMs: 1000, now: () => 0 });
    await read();
    await read();
    expect(list).toHaveBeenCalledTimes(1);
  });
});
