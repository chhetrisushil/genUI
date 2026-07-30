import { describe, expect, it } from "vitest";
import { type Blueprint, type LayoutNode, applyOperation, findNode } from "./blueprint.js";
import { stableStringify } from "./json.js";
import { type EditIntent, describeLayout, materializeEdits } from "./refine.js";

function widget(id: string, order: string, title?: string): LayoutNode {
  return {
    id,
    order,
    kind: "widget",
    span: 6,
    component: { name: "metric_card", version: "1.0.0" },
    props: title ? { title } : {},
  } as LayoutNode;
}

function bp(): Blueprint {
  return {
    blueprintId: "bp1",
    versionHash: "v0",
    parents: [],
    layout: {
      id: "root",
      order: "U",
      kind: "container",
      direction: "grid",
      span: 12,
      children: [widget("a", "G", "Revenue")],
    },
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "u", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
  };
}

function must<T>(r: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(r.error);
  return r.value;
}

describe("materializeEdits", () => {
  it("adds widgets/containers, minting fresh ids + ascending order keys", () => {
    const edits: EditIntent[] = [
      { op: "addContainer", parent: "root", direction: "row" },
      { op: "add", parent: "root", component: "bar_chart", title: "By region" },
    ];
    const ops = must(materializeEdits(bp(), edits));
    expect(ops).toHaveLength(2);
    expect(ops[0].type).toBe("insertNode");
    // Fresh ids don't collide with existing ("a").
    const ids = ops.map((o) => (o.type === "insertNode" ? o.node.id : ""));
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain("a");
  });

  it("order keys are computed against edits earlier in the same turn", () => {
    // Two adds under root → the second must sort AFTER the first (not collide).
    const ops = must(
      materializeEdits(bp(), [
        { op: "add", parent: "root", component: "metric_card" },
        { op: "add", parent: "root", component: "metric_card" },
      ])
    );
    const orders = ops.map((o) => (o.type === "insertNode" ? o.node.order : ""));
    expect(orders[0] < orders[1]).toBe(true);
  });

  it("setTitle then move retargets an existing node into a new container in one turn", () => {
    // bp() has 2 nodes (root, a) → the first minted id is r2.
    const ops = must(
      materializeEdits(bp(), [
        { op: "addContainer", parent: "root", direction: "column" },
        { op: "setTitle", node: "a", title: "Q3 Revenue" },
        { op: "move", node: "a", parent: "r2" },
      ])
    );
    const newId = ops[0].type === "insertNode" ? ops[0].node.id : "";
    expect(newId).toBe("r2");
    expect(ops[1]).toMatchObject({ type: "setProps", nodeId: "a", patch: { title: "Q3 Revenue" } });
    expect(ops[2]).toMatchObject({ type: "moveNode", nodeId: "a", newParentId: "r2" });
  });

  it("fails the whole turn on an invalid intent (missing node)", () => {
    const r = materializeEdits(bp(), [{ op: "setTitle", node: "ghost", title: "x" }]);
    expect(r.ok).toBe(false);
  });

  it("the materialized ops replay deterministically as a prompt op (zero-model scrub)", () => {
    const base = bp();
    const edits: EditIntent[] = [
      { op: "add", parent: "root", component: "timeseries_chart", title: "Trend" },
      { op: "setTitle", node: "a", title: "Renamed" },
    ];
    const ops = must(materializeEdits(base, edits));
    // Applying the prompt op == applying the primitives one by one.
    const viaPrompt = applyOperation(base, {
      type: "prompt",
      text: "make changes",
      materialized: ops,
    });
    let seq = base;
    for (const op of ops) seq = (applyOperation(seq, op) as { value: Blueprint }).value;
    expect(viaPrompt.ok).toBe(true);
    if (viaPrompt.ok)
      expect(stableStringify(viaPrompt.value.layout)).toBe(stableStringify(seq.layout));
    // The renamed widget + the new widget both exist.
    if (viaPrompt.ok) {
      const a = findNode(viaPrompt.value.layout, "a");
      expect(a?.kind === "widget" && a.props.title).toBe("Renamed");
    }
  });
});

describe("describeLayout", () => {
  it("renders the tree with ids, types, titles and binding state", () => {
    const text = describeLayout(bp());
    expect(text).toContain("root [container grid");
    expect(text).toContain('a [metric_card span=6] "Revenue" unbound');
  });
});
