import { describe, expect, it } from "vitest";
import {
  type Blueprint,
  type LayoutNode,
  type Operation,
  applyOperation,
  blueprintArtifact,
  findNode,
  foldOperations,
  mergeThreePlane,
  orderKeyAfterAll,
  orderKeyBetween,
} from "./blueprint.js";
import { stableStringify } from "./json.js";

// ── fixtures ─────────────────────────────────────────────────────────────────

function widget(
  id: string,
  order: string,
  extra: Partial<Record<string, unknown>> = {}
): LayoutNode {
  return {
    id,
    order,
    kind: "widget",
    span: 6,
    component: { name: "metric_card", version: "1.0.0" },
    props: {},
    ...extra,
  } as LayoutNode;
}

function genesis(): Blueprint {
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
      children: [widget("a", "G"), widget("b", "T")],
    },
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "u1", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
  };
}

function must<T>(r: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new Error(`expected ok, got: ${r.error}`);
  return r.value;
}

// ── LexoRank ─────────────────────────────────────────────────────────────────

describe("orderKeyBetween", () => {
  it("returns a key strictly between two bounds", () => {
    const k = orderKeyBetween("G", "T");
    expect(k > "G").toBe(true);
    expect(k < "T").toBe(true);
  });

  it("handles open bounds (prepend / append)", () => {
    const first = orderKeyBetween(null, "G");
    expect(first < "G").toBe(true);
    const last = orderKeyBetween("T", null);
    expect(last > "T").toBe(true);
  });

  it("survives 200 repeated midpoint inserts, order preserved and unique", () => {
    const lo = "0";
    let hi = "z";
    const keys: string[] = [];
    for (let i = 0; i < 200; i++) {
      const k = orderKeyBetween(lo, hi);
      expect(k > lo).toBe(true);
      expect(k < hi).toBe(true);
      keys.push(k);
      hi = k; // keep inserting between lo and the newest key
    }
    // Every generated key is distinct.
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("throws when lower bound is not below upper bound", () => {
    expect(() => orderKeyBetween("T", "G")).toThrow();
    expect(() => orderKeyBetween("G", "G")).toThrow();
  });

  it("orderKeyAfterAll sorts after every sibling", () => {
    const sibs = [{ order: "G" }, { order: "T" }, { order: "M" }];
    const k = orderKeyAfterAll(sibs);
    for (const s of sibs) expect(k > s.order).toBe(true);
  });
});

// ── reducer ──────────────────────────────────────────────────────────────────

describe("applyOperation", () => {
  it("insertNode appends under a container and sets parents", () => {
    const bp = must(
      applyOperation(genesis(), {
        type: "insertNode",
        parentId: "root",
        node: widget("c", orderKeyAfterAll([{ order: "G" }, { order: "T" }])),
      })
    );
    expect(findNode(bp.layout, "c")).toBeDefined();
    expect(bp.parents).toEqual(["v0"]);
    expect(bp.versionHash).toBe("");
  });

  it("insertNode rejects duplicate ids and missing/non-container parents", () => {
    expect(
      applyOperation(genesis(), { type: "insertNode", parentId: "root", node: widget("a", "Z") }).ok
    ).toBe(false);
    expect(
      applyOperation(genesis(), { type: "insertNode", parentId: "nope", node: widget("c", "Z") }).ok
    ).toBe(false);
    expect(
      applyOperation(genesis(), { type: "insertNode", parentId: "a", node: widget("c", "Z") }).ok
    ).toBe(false);
  });

  it("removeNode drops the subtree but refuses the root", () => {
    const bp = must(applyOperation(genesis(), { type: "removeNode", nodeId: "a" }));
    expect(findNode(bp.layout, "a")).toBeUndefined();
    expect(applyOperation(genesis(), { type: "removeNode", nodeId: "root" }).ok).toBe(false);
  });

  it("moveNode reparents and refuses moving a node into its own subtree", () => {
    // Build a nested container first.
    let bp = must(
      applyOperation(genesis(), {
        type: "insertNode",
        parentId: "root",
        node: {
          id: "col",
          order: "Z",
          kind: "container",
          direction: "column",
          span: 6,
          children: [],
        },
      })
    );
    bp = must(
      applyOperation(bp, { type: "moveNode", nodeId: "a", newParentId: "col", newOrder: "G" })
    );
    const col = findNode(bp.layout, "col");
    expect(col?.kind === "container" && col.children.some((c) => c.id === "a")).toBe(true);
    // Cannot move "col" into "a"'s subtree — and cannot move root.
    expect(
      applyOperation(bp, { type: "moveNode", nodeId: "root", newParentId: "col", newOrder: "G" }).ok
    ).toBe(false);
    expect(
      applyOperation(bp, { type: "moveNode", nodeId: "col", newParentId: "col", newOrder: "G" }).ok
    ).toBe(false);
  });

  it("setProps shallow-merges widget props; bindProvider sets the binding", () => {
    let bp = must(
      applyOperation(genesis(), { type: "setProps", nodeId: "a", patch: { units: "USD" } })
    );
    let a = findNode(bp.layout, "a");
    expect(a?.kind === "widget" && a.props.units).toBe("USD");
    bp = must(
      applyOperation(bp, {
        type: "bindProvider",
        nodeId: "a",
        opaqueHandle: "OPQ_1",
        priority: "P0",
      })
    );
    a = findNode(bp.layout, "a");
    expect(a?.kind === "widget" && a.binding?.opaqueHandle).toBe("OPQ_1");
  });

  it("remapProvider validates the handle matches the spec", () => {
    const spec = {
      opaqueHandle: "OPQ_1",
      executionGraph: [],
      reshaping: { engine: "JSONPath" as const, scriptRef: "s0" },
      outputShapeHash: "h0",
      cachePolicy: { ttlSeconds: 30, scope: "principal" as const },
    };
    const bp = must(
      applyOperation(genesis(), { type: "remapProvider", opaqueHandle: "OPQ_1", spec })
    );
    expect(bp.providers.OPQ_1).toEqual(spec);
    expect(
      applyOperation(genesis(), { type: "remapProvider", opaqueHandle: "OPQ_2", spec }).ok
    ).toBe(false);
  });

  it("prompt op applies its materialized primitives deterministically", () => {
    const op: Operation = {
      type: "prompt",
      text: "add a card",
      materialized: [
        { type: "insertNode", parentId: "root", node: widget("c", "Z") },
        { type: "setProps", nodeId: "c", patch: { title: "New" } },
      ],
    };
    const bp = must(applyOperation(genesis(), op));
    const c = findNode(bp.layout, "c");
    expect(c?.kind === "widget" && c.props.title).toBe("New");
  });
});

// ── scrub / replay ───────────────────────────────────────────────────────────

describe("foldOperations (history scrub)", () => {
  it("replaying the recorded ops reproduces the exact head — deterministically", () => {
    const ops: Operation[] = [
      { type: "insertNode", parentId: "root", node: widget("c", "Z") },
      { type: "setProps", nodeId: "c", patch: { title: "Rev" } },
      { type: "removeNode", nodeId: "b" },
    ];
    // Apply once to get "head".
    let head = genesis();
    for (const op of ops) head = must(applyOperation(head, op));
    // Scrub = replay from genesis; layout+providers must match byte-for-byte.
    const scrubbed = must(foldOperations(genesis(), ops));
    expect(stableStringify(scrubbed.layout)).toBe(stableStringify(head.layout));
    expect(stableStringify(scrubbed.providers)).toBe(stableStringify(head.providers));
  });

  it("surfaces the failing op index on an invalid replay", () => {
    const r = foldOperations(genesis(), [{ type: "removeNode", nodeId: "ghost" }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("op #0");
  });
});

// ── content addressing ───────────────────────────────────────────────────────

describe("blueprintArtifact", () => {
  it("is stable to key order and independent of meta/versionHash", () => {
    const a = genesis();
    const b: Blueprint = {
      ...a,
      versionHash: "different",
      meta: { ...a.meta, author: "someone-else", createdAt: "2027-09-09T00:00:00Z" },
    };
    expect(stableStringify(blueprintArtifact(a))).toBe(stableStringify(blueprintArtifact(b)));
  });

  it("changes when the layout changes", () => {
    const a = genesis();
    const b = must(applyOperation(a, { type: "setProps", nodeId: "a", patch: { title: "x" } }));
    expect(stableStringify(blueprintArtifact({ ...b, blueprintId: a.blueprintId }))).not.toBe(
      stableStringify(blueprintArtifact(a))
    );
  });
});

// ── three-plane merge ────────────────────────────────────────────────────────

describe("mergeThreePlane", () => {
  it("merges disjoint layout insertions with no conflict", () => {
    const base = genesis();
    const ours = must(
      applyOperation(base, { type: "insertNode", parentId: "root", node: widget("c", "Z") })
    );
    const theirs = must(
      applyOperation(base, { type: "insertNode", parentId: "root", node: widget("d", "j") })
    );
    const m = mergeThreePlane(base, ours, theirs);
    expect(m.conflicts).toHaveLength(0);
    expect(findNode(m.layout, "c")).toBeDefined();
    expect(findNode(m.layout, "d")).toBeDefined();
  });

  it("flags a move/move conflict when both reparent the same node differently", () => {
    let base = must(
      applyOperation(genesis(), {
        type: "insertNode",
        parentId: "root",
        node: { id: "c1", order: "Z", kind: "container", direction: "row", span: 6, children: [] },
      })
    );
    base = must(
      applyOperation(base, {
        type: "insertNode",
        parentId: "root",
        node: { id: "c2", order: "j", kind: "container", direction: "row", span: 6, children: [] },
      })
    );
    const ours = must(
      applyOperation(base, { type: "moveNode", nodeId: "a", newParentId: "c1", newOrder: "G" })
    );
    const theirs = must(
      applyOperation(base, { type: "moveNode", nodeId: "a", newParentId: "c2", newOrder: "G" })
    );
    const m = mergeThreePlane(base, ours, theirs);
    expect(m.conflicts.some((c) => c.kind === "move/move" && c.ref === "a")).toBe(true);
  });

  it("flags remove/edit and edit/edit conflicts", () => {
    const base = genesis();
    const removed = must(applyOperation(base, { type: "removeNode", nodeId: "a" }));
    const edited = must(
      applyOperation(base, { type: "setProps", nodeId: "a", patch: { title: "keep me" } })
    );
    const m1 = mergeThreePlane(base, removed, edited);
    expect(m1.conflicts.some((c) => c.kind === "remove/edit" && c.ref === "a")).toBe(true);

    const ours = must(
      applyOperation(base, { type: "setProps", nodeId: "a", patch: { title: "ours" } })
    );
    const theirs = must(
      applyOperation(base, { type: "setProps", nodeId: "a", patch: { title: "theirs" } })
    );
    const m2 = mergeThreePlane(base, ours, theirs);
    expect(m2.conflicts.some((c) => c.kind === "edit/edit" && c.ref === "a")).toBe(true);
  });

  it("takes a one-sided edit cleanly (no conflict)", () => {
    const base = genesis();
    const ours = must(
      applyOperation(base, { type: "setProps", nodeId: "a", patch: { title: "ours only" } })
    );
    const m = mergeThreePlane(base, ours, base);
    expect(m.conflicts).toHaveLength(0);
    const a = findNode(m.layout, "a");
    expect(a?.kind === "widget" && a.props.title).toBe("ours only");
  });

  it("provider plane: keyed union merges disjoint handles, conflicts on both-changed", () => {
    const spec = (h: string, ttl: number) => ({
      opaqueHandle: h,
      executionGraph: [],
      reshaping: { engine: "JSONPath" as const, scriptRef: "s" },
      outputShapeHash: "h",
      cachePolicy: { ttlSeconds: ttl, scope: "principal" as const },
    });
    const base = genesis();
    const ours = must(
      applyOperation(base, {
        type: "remapProvider",
        opaqueHandle: "OPQ_1",
        spec: spec("OPQ_1", 30),
      })
    );
    const theirs = must(
      applyOperation(base, {
        type: "remapProvider",
        opaqueHandle: "OPQ_2",
        spec: spec("OPQ_2", 30),
      })
    );
    const m = mergeThreePlane(base, ours, theirs);
    expect(m.conflicts).toHaveLength(0);
    expect(Object.keys(m.providers).sort()).toEqual(["OPQ_1", "OPQ_2"]);

    // Same handle changed differently on both sides → conflict.
    const withBase = must(
      applyOperation(base, {
        type: "remapProvider",
        opaqueHandle: "OPQ_1",
        spec: spec("OPQ_1", 10),
      })
    );
    const o = must(
      applyOperation(withBase, {
        type: "remapProvider",
        opaqueHandle: "OPQ_1",
        spec: spec("OPQ_1", 20),
      })
    );
    const t = must(
      applyOperation(withBase, {
        type: "remapProvider",
        opaqueHandle: "OPQ_1",
        spec: spec("OPQ_1", 99),
      })
    );
    const m2 = mergeThreePlane(withBase, o, t);
    expect(m2.conflicts.some((c) => c.plane === "provider" && c.ref === "OPQ_1")).toBe(true);
  });
});
