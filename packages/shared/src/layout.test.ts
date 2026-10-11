import { describe, expect, it } from "vitest";
import { type PublicLayoutSchema, type UIComponent, groupByView, viewsOf } from "./layout.js";

// Moved from the server's compose/output-types.test.ts (6.3 D1c): these test shared's own
// helpers, and the server's planner no longer touches the layout types. Deleted with layout.ts (E1).
const comp = (id: string, over: Partial<UIComponent> = {}): UIComponent => ({
  id,
  type: "metric_card",
  position: { x: 0, y: 0, w: 3, h: 2 },
  priority: "P1",
  ...over,
});

const layout = (over: Partial<PublicLayoutSchema>): PublicLayoutSchema => ({
  blueprintId: "d",
  title: "t",
  components: [],
  ...over,
});

describe("viewsOf / groupByView — legacy-grid shim", () => {
  it("treats a viewless layout as one implicit grid", () => {
    const l = layout({ components: [comp("a"), comp("b")] });
    expect(viewsOf(l)).toEqual([{ id: "main", kind: "grid" }]);
    const groups = groupByView(l);
    expect(groups).toHaveLength(1);
    expect(groups[0].view.kind).toBe("grid");
    expect(groups[0].components.map((c) => c.id)).toEqual(["a", "b"]);
  });

  it("groups components by viewId, sending unassigned ones to the first view", () => {
    const l = layout({
      components: [comp("a", { viewId: "g" }), comp("b", { viewId: "f" }), comp("c")],
      views: [
        { id: "g", kind: "grid" },
        { id: "f", kind: "form" },
      ],
    });
    const groups = groupByView(l);
    expect(groups.map((g) => g.view.id)).toEqual(["g", "f"]);
    expect(groups[0].components.map((c) => c.id)).toEqual(["a", "c"]); // c unassigned → first
    expect(groups[1].components.map((c) => c.id)).toEqual(["b"]);
  });
});
