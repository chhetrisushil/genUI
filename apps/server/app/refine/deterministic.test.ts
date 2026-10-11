import type { PublicLayoutSchema } from "@genui/shared";
import { type Experience, apply } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { deterministicRefine } from "./deterministic";

const layout: PublicLayoutSchema = {
  blueprintId: "d",
  title: "T",
  components: [
    {
      id: "rev",
      type: "timeseries_chart",
      title: "Revenue trend",
      position: { x: 0, y: 0, w: 8, h: 4 },
      priority: "P0",
    },
    {
      id: "top",
      type: "data_table",
      title: "Top products",
      position: { x: 0, y: 4, w: 6, h: 4 },
      priority: "P1",
    },
    {
      id: "reg",
      type: "bar_chart",
      title: "Revenue by region",
      position: { x: 6, y: 4, w: 6, h: 4 },
      priority: "P1",
    },
  ],
};

/** A node for each widget with a built-in-reshaped tool, so a priority change has a binding to re-pin. */
const manifest: PrivateExecutionManifest = {
  nodes: layout.components.map((c) => ({
    id: `n_${c.id}`,
    componentId: c.id,
    componentType: c.type,
    outputHandle: `OPQ_${c.id}`,
    tool: "sales.summary",
    params: {},
    dependsOn: [],
    expectedSchemaHash: "h",
    reshape: {},
    priority: c.priority ?? "P1",
  })) as PrivateExecutionManifest["nodes"],
};

/** The three-widget dashboard as the sealed Experience a stored checkpoint is. */
function expOf(): Experience {
  const r = artifactsToExperience({
    dashboardId: "d",
    ownerId: "alice",
    layout: {
      ...layout,
      components: layout.components.map((c) => ({ ...c, opaqueHandle: `OPQ_${c.id}` })),
    },
    manifest,
    intent: { objective: "x", source: "user" },
    meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
  });
  if (r.experience === undefined) throw new Error("fixture did not convert");
  return r.experience;
}
const refine = (instr: string, target?: string) => deterministicRefine(expOf(), instr, target);

const OP_TYPE: Record<string, string> = {
  remove: "removeNode",
  resize: "setPlacement",
  move: "setPlacement",
  rename: "setLabel",
  priority: "bindProvider",
};

describe("deterministic refine — no-LLM edits", () => {
  const cases: [string, string, string][] = [
    ["remove the top products table", "remove", "top"],
    ["make the revenue trend bigger", "resize", "rev"],
    ["make revenue chart full width", "resize", "rev"],
    ["move the region bars to the top", "move", "reg"],
    ["rename Top products to Best sellers", "rename", "top"],
    ["make the revenue trend load lazily", "priority", "rev"],
    ["shrink the top products table", "resize", "top"],
    ["load the region bars first", "priority", "reg"],
  ];
  for (const [instr, kind, cid] of cases) {
    it(`handles "${instr}" without the LLM`, () => {
      const r = refine(instr);
      expect(r, "should be handled deterministically").not.toBeNull();
      expect(r!.ops[0]).toMatchObject({ type: OP_TYPE[kind], nodeId: cid });
    });
  }
});

describe("deterministic refine — clicked-widget context", () => {
  it("resolves 'make it bigger' to the clicked widget", () => {
    const r = refine("make it bigger", "reg");
    expect(r).not.toBeNull();
    expect(r!.ops[0]).toMatchObject({ type: "setPlacement", nodeId: "reg" });
  });
  it("resolves 'remove this' to the clicked widget", () => {
    const r = refine("remove this", "top");
    expect(r!.ops[0]).toMatchObject({ type: "removeNode", nodeId: "top" });
  });
  it("still honors an explicitly named widget over the clicked one", () => {
    const r = refine("make the top products table bigger", "reg");
    expect(r!.ops[0]).toMatchObject({ nodeId: "top" });
  });
  it("without context, a pronoun-only instruction is ambiguous → LLM", () => {
    expect(refine("make it bigger")).toBeNull();
  });
});

describe("deterministic refine — falls back to the LLM", () => {
  for (const instr of [
    "add an average order value metric",
    "filter for EMEA only",
    "change the region bars to a line chart",
    "show me sales by category",
    "group revenue by region",
    "compare this month to last month",
    "why is revenue down",
    // "hide" reads as reversible visibility, but a deterministic remove would
    // permanently delete the widget and prune its data binding — defer to the LLM.
    "hide the top products table",
  ]) {
    it(`defers "${instr}" to the LLM`, () => {
      expect(refine(instr)).toBeNull();
    });
  }

  it("never turns 'hide' into a destructive remove op", () => {
    const r = refine("hide the revenue chart", "rev");
    // Even with a clicked widget, hide must not deterministically remove it.
    if (r) expect(r.ops.every((o) => o.type !== "removeNode")).toBe(true);
  });
});

describe("deterministic refine — sub-widget edits defer to the LLM", () => {
  // A mechanical verb on a widget's INTERNALS must NOT delete/resize the whole
  // widget — these go to the LLM, which reshapes the widget's data/config.
  for (const instr of [
    "remove the revenue column from the top products table",
    "drop the units column from the table",
    "remove the forecast series from the revenue chart",
    "take out the second metric from the chart",
    "exclude the profit line from the chart",
    "remove the totals row from the table",
    "make the revenue column wider",
    "move the legend to the bottom",
    "rename the units column to quantity",
    "remove the APAC category from the region chart",
  ]) {
    it(`defers "${instr}" to the LLM`, () => {
      expect(refine(instr)).toBeNull();
    });
  }

  it("does NOT delete the whole widget even with a clicked table in context", () => {
    // The dangerous case: clicked-widget context + a "remove … column" instruction.
    const r = refine("remove the revenue column", "top");
    expect(r).toBeNull();
  });
});

describe("deterministic refine — whole-widget ops still fast-path", () => {
  // A container word alone (no internal noun, no "from <container>") is still a
  // whole-widget op and must NOT be over-deferred.
  const cases: [string, string, string][] = [
    ["remove the revenue trend chart", "remove", "rev"],
    ["delete the top products table", "remove", "top"],
    ["remove the top products table from the dashboard", "remove", "top"],
  ];
  for (const [instr, kind, cid] of cases) {
    it(`still handles "${instr}" deterministically`, () => {
      const r = refine(instr);
      expect(r, "should stay on the fast path").not.toBeNull();
      expect(r!.ops[0]).toMatchObject({ type: OP_TYPE[kind], nodeId: cid });
    });
  }
});

// ── Over the offline-plan fixture: the operations themselves, 1-based on the grid ────────────
// Read off a sealed Experience (`label.fallback`, `type`, placement) and emitted as loom-ui ops.

describe("deterministic refine — over the Experience", () => {
  async function head(): Promise<{ exp: Experience }> {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const r = artifactsToExperience({
      dashboardId: "dash_1",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    if (r.experience === undefined || blockingFindings(r.findings).length > 0)
      throw new Error("fixture did not convert");
    return { exp: r.experience };
  }

  it("emits the operation itself, 1-based on the grid", async () => {
    const { exp } = await head();
    // revenue_trend sits at x 0, y 0, 8 wide, 4 tall (0-based) = column 1, row 1.
    expect(deterministicRefine(exp, "make the revenue trend bigger")!.ops).toEqual([
      { type: "setPlacement", nodeId: "revenue_trend", span: 10, row: 1, rowSpan: 5, column: 1 },
    ]);
    expect(deterministicRefine(exp, "remove the stockout risk table")!.ops).toEqual([
      { type: "removeNode", nodeId: "low_stock" },
    ]);
  });

  it("matches a node by its label's fallback text", async () => {
    const { exp } = await head();
    const r = deterministicRefine(exp, "rename top products to best sellers");
    expect(r!.ops).toEqual([expect.objectContaining({ type: "setLabel", nodeId: "top_products" })]);
    expect(r!.summary).toBe('Renamed "Top products (30d)" to "best sellers".');
  });

  it("defers what needs the model", async () => {
    const { exp } = await head();
    for (const instr of [
      "add an average order value metric",
      "remove the revenue column from the stockout risk table",
      "hide the top products table",
      "why is revenue down",
    ])
      expect(deterministicRefine(exp, instr), instr).toBeNull();
  });

  it("will not resize or move a node that is not placed on the grid", async () => {
    const { exp } = await head();
    const cleared = apply(exp, {
      type: "setPlacement",
      nodeId: "low_stock",
      row: null,
      rowSpan: null,
      column: null,
    });
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(deterministicRefine(cleared.value, "make the stockout risk table bigger")).toBeNull();
    // A whole-widget remove needs no placement.
    expect(deterministicRefine(cleared.value, "remove the stockout risk table")).not.toBeNull();
  });

  it("will not re-prioritise a node with no data to schedule", async () => {
    const { exp } = await head();
    const unbound = apply(exp, { type: "removeNode", nodeId: "low_stock" });
    expect(unbound.ok).toBe(true);
    // No node left to match: the instruction falls to the LLM.
    if (unbound.ok)
      expect(deterministicRefine(unbound.value, "load the stockout risk table first")).toBeNull();
  });
});
