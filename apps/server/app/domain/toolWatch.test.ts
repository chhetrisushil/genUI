import { describe, expect, it } from "vitest";
import type { ToolBaseline } from "../store/toolBaselines";
import type { ToolInfo } from "../wiring";
import { type ToolWatchDeps, runScan } from "./toolWatch";

// Flap-guard state machine, exercised with in-memory fakes (no DB, no MCP): a new
// tool needs 2 consecutive sightings before it's announced; a missing one needs 2
// consecutive misses before it's declared removed.

const tool = (name: string, schemaHash = "h1"): ToolInfo => ({
  name,
  description: `${name} tool`,
  inputSchema: {},
  schemaHash,
});

function harness(initial: ToolInfo[]) {
  const state = { tools: initial };
  const baselines = new Map<string, ToolBaseline>();
  const notes: { type: string; tool: unknown }[] = [];
  const deps: ToolWatchDeps = {
    listTools: async () => state.tools,
    listBaselines: async () => [...baselines.values()],
    upsertBaseline: async (b) => {
      baselines.set(b.toolName, { ...b, missCount: 0 }); // upsert resets miss_count
    },
    removeBaseline: async (name) => {
      baselines.delete(name);
    },
    bumpMiss: async (name) => {
      const b = baselines.get(name)!;
      b.missCount += 1;
      return b.missCount;
    },
    notify: async (type, payload) => {
      notes.push({ type, tool: payload.tool });
    },
  };
  return { deps, baselines, notes, state };
}

describe("tool-watch flap-guarded scan", () => {
  it("announces a new tool only on its SECOND consecutive sighting", async () => {
    const h = harness([tool("sales.forecast")]);

    const first = await runScan(h.deps);
    expect(first.discovered).toEqual([]); // sighting 1 → recorded, not announced
    expect(h.baselines.get("sales.forecast")?.announced).toBe(false);
    expect(h.notes).toHaveLength(0);

    const second = await runScan(h.deps);
    expect(second.discovered).toEqual(["sales.forecast"]); // sighting 2 → announced
    expect(h.notes).toEqual([{ type: "tool_discovered", tool: "sales.forecast" }]);

    const third = await runScan(h.deps);
    expect(third.discovered).toEqual([]); // already announced, unchanged → quiet
  });

  it("reports a schema change on an announced tool", async () => {
    const h = harness([tool("sales.summary", "hashA")]);
    await runScan(h.deps);
    await runScan(h.deps); // now announced

    h.state.tools = [tool("sales.summary", "hashB")]; // backend redeploy → new hash
    const out = await runScan(h.deps);
    expect(out.changed).toEqual(["sales.summary"]);
    expect(h.notes.at(-1)).toEqual({ type: "tool_changed", tool: "sales.summary" });
    expect(h.baselines.get("sales.summary")?.schemaHash).toBe("hashB");
  });

  it("removes an announced tool only after TWO consecutive misses", async () => {
    const h = harness([tool("inventory.levels")]);
    await runScan(h.deps);
    await runScan(h.deps); // announced
    h.notes.length = 0;

    h.state.tools = []; // tool disappears
    const miss1 = await runScan(h.deps);
    expect(miss1.removed).toEqual([]); // 1 miss — still tentatively present
    expect(h.baselines.has("inventory.levels")).toBe(true);

    const miss2 = await runScan(h.deps);
    expect(miss2.removed).toEqual(["inventory.levels"]); // 2 misses → removed
    expect(h.notes).toEqual([{ type: "tool_removed", tool: "inventory.levels" }]);
    expect(h.baselines.has("inventory.levels")).toBe(false);
  });

  it("silently drops a tool that flapped in and out before being announced", async () => {
    const h = harness([tool("blip")]);
    await runScan(h.deps); // sighting 1, unannounced

    h.state.tools = [];
    await runScan(h.deps); // miss 1
    const out = await runScan(h.deps); // miss 2 → removed, but never announced
    expect(out.removed).toEqual([]); // no user-facing removal for an unannounced tool
    expect(h.notes).toHaveLength(0);
    expect(h.baselines.has("blip")).toBe(false);
  });

  it("resets the miss counter when a tool reappears", async () => {
    const h = harness([tool("flaky")]);
    await runScan(h.deps);
    await runScan(h.deps); // announced
    h.state.tools = [];
    await runScan(h.deps); // miss 1
    h.state.tools = [tool("flaky")]; // back before the 2nd miss
    await runScan(h.deps); // re-seen → upsert resets miss_count
    expect(h.baselines.get("flaky")?.missCount).toBe(0);
    h.state.tools = [];
    const out = await runScan(h.deps); // miss 1 again (not 2) → still present
    expect(out.removed).toEqual([]);
    expect(h.baselines.has("flaky")).toBe(true);
  });
});
