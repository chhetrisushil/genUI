// FROZEN (6.3 E1): the IR -> legacy Blueprint mapper's tests, moved from `@genui/shared` with the mapper.
import { figmaToIR } from "@genui/shared";
import { describe, expect, it } from "vitest";
import { irToLegacyBlueprint } from "./ingest";
import { LegacyBlueprint, findLegacyNode, walkLegacy } from "./model";

describe("irToBlueprint", () => {
  const ir = figmaToIR({
    name: "D",
    document: {
      name: "root",
      type: "FRAME",
      layoutMode: "VERTICAL",
      children: [
        { name: "Revenue Trend", type: "FRAME" },
        { name: "Orders", type: "FRAME" },
      ],
    },
  });

  it("produces a valid, UNBOUND blueprint with a container root and stable ids", () => {
    const bp = irToLegacyBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const full = { ...bp, versionHash: "" };
    expect(LegacyBlueprint.safeParse(full).success).toBe(true);
    expect(bp.layout.id).toBe("root");
    expect(bp.layout.kind).toBe("container");
    // Widgets are unbound; providers empty.
    let widgets = 0;
    let bound = 0;
    walkLegacy(bp.layout, (n) => {
      if (n.kind === "widget") {
        widgets++;
        if (n.binding) bound++;
      }
    });
    expect(widgets).toBe(2);
    expect(bound).toBe(0);
    expect(Object.keys(bp.providers)).toHaveLength(0);
    // Vocabulary floor lists the components used.
    expect(bp.vocabularyFloor.components.map((c) => c.name)).toContain("timeseries_chart");
  });

  it("is deterministic — same IR yields identical ids/orders", () => {
    const a = irToLegacyBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const b = irToLegacyBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(JSON.stringify(a.layout)).toBe(JSON.stringify(b.layout));
    // Sibling widgets carry ascending order keys.
    const orders: string[] = [];
    walkLegacy(a.layout, (n, parent) => {
      if (parent && parent.id === "root") orders.push(n.order);
    });
    expect([...orders]).toEqual([...orders].sort());
  });

  it("keeps findLegacyNode working on generated ids", () => {
    const bp = irToLegacyBlueprint(ir, {
      blueprintId: "bp1",
      author: "u",
      sourceKind: "figma",
      createdAt: "2026-01-01T00:00:00Z",
    });
    expect(findLegacyNode(bp.layout, "root")).toBeDefined();
  });
});
