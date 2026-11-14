import type { ContainerNode, Operation } from "@loomwork/ui-core";
import { describe, expect, it } from "vitest";
import { insert, widget } from "../services/authoringFixtures.test-support";
import { AUTHOR_OPS, authorOpRefusal } from "./ops";

// The author-op allowlist (user ruling U10): the wire's ops are checked at the top level, inside a
// `prompt`, and as the fields of an inserted node.

const NODE_ID = "n1";
const container = (extra: Partial<ContainerNode> = {}): ContainerNode => ({
  id: "c1",
  order: "V",
  kind: "container",
  direction: "row",
  span: 12,
  children: [],
  ...extra,
});

const ALLOWED: Operation[] = [
  insert("root", widget(NODE_ID, "V")),
  { type: "removeNode", nodeId: NODE_ID },
  { type: "moveNode", nodeId: NODE_ID, newParentId: "root", newOrder: "W" },
  { type: "setProps", nodeId: NODE_ID, patch: { unit: "USD" } },
  { type: "setLabel", nodeId: NODE_ID, label: { key: "k", fallback: "K" } },
  { type: "setTitle", nodeId: "root", title: { key: "k", fallback: "K" } },
  { type: "setPlacement", nodeId: NODE_ID, span: 3 },
  { type: "bindProvider", nodeId: NODE_ID, handle: "h" },
  { type: "unbindProvider", nodeId: NODE_ID },
  { type: "removeProvider", handle: "h" },
  { type: "prompt", text: "t", materialized: [{ type: "removeNode", nodeId: NODE_ID }] },
];

describe("the author-op allowlist", () => {
  it("lists exactly the twelve ops of the ruling", () => {
    expect([...AUTHOR_OPS].sort()).toEqual(
      [
        "bindProvider",
        "insertNode",
        "moveNode",
        "prompt",
        "remapProvider",
        "removeNode",
        "removeProvider",
        "setLabel",
        "setPlacement",
        "setProps",
        "setTitle",
        "unbindProvider",
      ].sort()
    );
  });

  it.each(ALLOWED.map((op) => [op.type, op] as const))("accepts %s", (_t, op) => {
    expect(authorOpRefusal(op)).toBeUndefined();
  });

  it("accepts remapProvider", () => {
    expect(
      authorOpRefusal({
        type: "remapProvider",
        handle: "h",
        spec: {
          handle: "h",
          executionGraph: [],
          reshaping: { engine: "Named", scriptRef: "a|b" },
          outputShapeHash: "",
          cachePolicy: { ttlSeconds: 0, scope: "principal" },
        },
      })
    ).toBeUndefined();
  });

  it.each([
    ["declassifyHandle", { type: "declassifyHandle", handle: "h", to: "internal" }],
    ["declassifyProjection", { type: "declassifyProjection", projection: "p" }],
    [
      "bindProjection",
      {
        type: "bindProjection",
        nodeId: NODE_ID,
        projection: { id: "p", path: "x", version: "1" },
      },
    ],
    ["setRole", { type: "setRole", nodeId: "root", role: "tabs" }],
  ] as const)("refuses %s by name", (name, op) => {
    const r = authorOpRefusal(op as unknown as Operation);
    expect(r?.code).toBe("op-not-allowed");
    expect(r?.message).toContain(name);
  });

  it("holds the ops NESTED in a prompt to the same list", () => {
    for (const inner of [
      { type: "declassifyHandle", handle: "h" },
      { type: "setRole", nodeId: "root", role: "tabs" },
    ] as unknown as Operation[]) {
      const r = authorOpRefusal({ type: "prompt", text: "t", materialized: [inner] });
      expect(r?.code).toBe("op-not-allowed");
    }
    // ... also two levels down.
    expect(
      authorOpRefusal({
        type: "prompt",
        text: "outer",
        materialized: [
          {
            type: "prompt",
            text: "inner",
            materialized: [{ type: "setRole", nodeId: "root", role: "x" }],
          },
        ],
      })?.code
    ).toBe("op-not-allowed");
  });

  it("refuses a refused capability smuggled in as a field of an inserted node", () => {
    const withRole = insert("root", container({ role: "tabs" }));
    expect(authorOpRefusal(withRole)?.code).toBe("node-not-allowed");
    const owned = insert("root", container({ owner: "planner" }));
    expect(authorOpRefusal(owned)?.code).toBe("node-not-allowed");
    const projected = insert(
      "root",
      widget(NODE_ID, "V", { projection: { id: "p", path: "x", version: "1" } })
    );
    expect(authorOpRefusal(projected)?.code).toBe("node-not-allowed");
    // Nested inside an inserted container, and inside a prompt.
    const deep = insert("root", container({ children: [container({ id: "c2", role: "tabs" })] }));
    expect(authorOpRefusal(deep)?.code).toBe("node-not-allowed");
    expect(authorOpRefusal({ type: "prompt", text: "t", materialized: [withRole] })?.code).toBe(
      "node-not-allowed"
    );
  });

  it("accepts a plain inserted subtree", () => {
    expect(
      authorOpRefusal(insert("root", container({ children: [widget(NODE_ID, "V")] })))
    ).toBeUndefined();
  });
});
