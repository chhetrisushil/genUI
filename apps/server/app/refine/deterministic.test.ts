import type { PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { tryDeterministicRefine } from "./deterministic";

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

describe("deterministic refine — no-LLM layout edits", () => {
  const cases: [string, string, string][] = [
    ["remove the top products table", "remove", "top"],
    ["make the revenue trend bigger", "resize", "rev"],
    ["make revenue chart full width", "resize", "rev"],
    ["move the region bars to the top", "move", "reg"],
    ["rename Top products to Best sellers", "configure", "top"],
    ["make the revenue trend load lazily", "configure", "rev"],
    ["shrink the top products table", "resize", "top"],
    ["load the region bars first", "configure", "reg"],
  ];
  for (const [instr, op, cid] of cases) {
    it(`handles "${instr}" without the LLM`, () => {
      const r = tryDeterministicRefine(layout, instr);
      expect(r, "should be handled deterministically").not.toBeNull();
      expect(r!.ops[0].op).toBe(op);
      expect(r!.ops[0].componentId).toBe(cid);
    });
  }
});

describe("deterministic refine — clicked-widget context", () => {
  it("resolves 'make it bigger' to the clicked widget", () => {
    const r = tryDeterministicRefine(layout, "make it bigger", "reg");
    expect(r).not.toBeNull();
    expect(r!.ops[0]).toMatchObject({ op: "resize", componentId: "reg" });
  });
  it("resolves 'remove this' to the clicked widget", () => {
    const r = tryDeterministicRefine(layout, "remove this", "top");
    expect(r!.ops[0]).toMatchObject({ op: "remove", componentId: "top" });
  });
  it("still honors an explicitly named widget over the clicked one", () => {
    const r = tryDeterministicRefine(layout, "make the top products table bigger", "reg");
    expect(r!.ops[0].componentId).toBe("top");
  });
  it("without context, a pronoun-only instruction is ambiguous → LLM", () => {
    expect(tryDeterministicRefine(layout, "make it bigger")).toBeNull();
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
      expect(tryDeterministicRefine(layout, instr)).toBeNull();
    });
  }

  it("never turns 'hide' into a destructive remove op", () => {
    const r = tryDeterministicRefine(layout, "hide the revenue chart", "rev");
    // Even with a clicked widget, hide must not deterministically remove it.
    if (r) expect(r.ops.every((o) => o.op !== "remove")).toBe(true);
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
      expect(tryDeterministicRefine(layout, instr)).toBeNull();
    });
  }

  it("does NOT delete the whole widget even with a clicked table in context", () => {
    // The dangerous case: clicked-widget context + a "remove … column" instruction.
    const r = tryDeterministicRefine(layout, "remove the revenue column", "top");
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
  for (const [instr, op, cid] of cases) {
    it(`still handles "${instr}" deterministically`, () => {
      const r = tryDeterministicRefine(layout, instr);
      expect(r, "should stay on the fast path").not.toBeNull();
      expect(r!.ops[0].op).toBe(op);
      expect(r!.ops[0].componentId).toBe(cid);
    });
  }
});
