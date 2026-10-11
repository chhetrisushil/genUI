import { describe, expect, it } from "vitest";
import type { Experience, ExperienceNode } from "./api.js";
import {
  CLIENT_OPS,
  approverChoices,
  bindProviderOp,
  canVote,
  clampQuorum,
  containersOf,
  editableTitle,
  findNode,
  hasOtherApprover,
  insertContainerOp,
  insertWidgetOp,
  isClientOp,
  moveNodeOp,
  moveTargets,
  nodeTitle,
  removeNodeOp,
  setSpanOp,
  setTitleOp,
  unbindProviderOp,
  walkNodes,
} from "./model.js";

type Container = Extract<ExperienceNode, { kind: "container" }>;
const sem = (id: string, label?: string, order = "a"): ExperienceNode => ({
  id,
  order,
  kind: "semantic",
  span: 6,
  type: "metric_card",
  typeVersion: "1.0.0",
  ...(label !== undefined && { label: { key: label, fallback: label } }),
  props: {},
});
const box = (id: string, children: ExperienceNode[] = [], order = "a"): Container => ({
  id,
  order,
  kind: "container",
  direction: "row",
  span: 12,
  children,
});
const root: Container = box("root", [
  sem("w1", "Revenue", "a"),
  box("inner", [sem("w2", undefined, "a")], "b"),
]);

describe("the tree helpers", () => {
  it("walk is parent-first; find and containersOf read the same tree", () => {
    const seen: string[] = [];
    walkNodes(root, (n) => seen.push(n.id));
    expect(seen).toEqual(["root", "w1", "inner", "w2"]);
    expect(findNode(root, "w2")?.id).toBe("w2");
    expect(findNode(root, "nope")).toBeUndefined();
    expect(containersOf(root).map((c) => c.id)).toEqual(["root", "inner"]);
  });

  it("a node is called by its label's text, else its type (a container: its title, else its direction)", () => {
    expect(nodeTitle(sem("w1", "Revenue"))).toBe("Revenue");
    expect(nodeTitle(sem("w2"))).toBe("metric_card");
    expect(nodeTitle(box("c"))).toBe("row");
    expect(nodeTitle({ ...box("c"), title: { key: "Region", fallback: "Region" } })).toBe("Region");
    expect(editableTitle(sem("w2"))).toBe("");
    expect(editableTitle(sem("w1", "Revenue"))).toBe("Revenue");
  });

  it("a node cannot move under itself or its own descendants", () => {
    expect(moveTargets(root, findNode(root, "inner") as ExperienceNode).map((c) => c.id)).toEqual([
      "root",
    ]);
    expect(moveTargets(root, findNode(root, "w1") as ExperienceNode).map((c) => c.id)).toEqual([
      "root",
      "inner",
    ]);
  });
});

describe("operations", () => {
  it("a widget title edit is setLabel (key = text), an empty one clears; a container's is setTitle", () => {
    expect(setTitleOp(sem("w1"), "  Orders ")).toEqual({
      type: "setLabel",
      nodeId: "w1",
      label: { key: "Orders", fallback: "Orders" },
    });
    expect(setTitleOp(sem("w1"), "   ")).toEqual({ type: "setLabel", nodeId: "w1", label: null });
    expect(setTitleOp(box("c"), "Region")).toEqual({
      type: "setTitle",
      nodeId: "c",
      title: { key: "Region", fallback: "Region" },
    });
    expect(setTitleOp(box("c"), "")).toEqual({ type: "setTitle", nodeId: "c", title: null });
  });

  it("insert mints a base-62 order key after the last sibling, a label only when a title was typed", () => {
    const op = insertWidgetOp(root, "bar_chart", "Sales", "n_x") as unknown as {
      type: "insertNode";
      node: { order: string };
    };
    expect(op).toMatchObject({
      type: "insertNode",
      parentId: "root",
      node: {
        id: "n_x",
        kind: "semantic",
        type: "bar_chart",
        typeVersion: "1.0.0",
        span: 6,
        label: { key: "Sales", fallback: "Sales" },
        props: {},
      },
    });
    expect(op.node.order).toMatch(/^[0-9A-Za-z]+$/);
    expect(op.node.order > "b").toBe(true); // after the last sibling ("b")
    const bare = insertWidgetOp(root, "bar_chart", "  ", "n_y");
    expect((bare as unknown as { node: Record<string, unknown> }).node).not.toHaveProperty("label");
    expect(insertContainerOp(root, "grid", "n_z")).toMatchObject({
      type: "insertNode",
      node: { id: "n_z", kind: "container", direction: "grid", span: 12, children: [] },
    });
  });

  it("move appends under the target; span is clamped 1-12; bind / unbind / remove are the plain ops", () => {
    const inner = findNode(root, "inner") as Container;
    const mv = moveNodeOp("w1", inner);
    expect(mv).toMatchObject({ type: "moveNode", nodeId: "w1", newParentId: "inner" });
    expect((mv as { newOrder: string }).newOrder > "a").toBe(true);
    expect(setSpanOp("w1", 99)).toEqual({ type: "setPlacement", nodeId: "w1", span: 12 });
    expect(setSpanOp("w1", 0)).toEqual({ type: "setPlacement", nodeId: "w1", span: 1 });
    expect(bindProviderOp("w1", "OPQ_1")).toEqual({
      type: "bindProvider",
      nodeId: "w1",
      handle: "OPQ_1",
      priority: "P1",
    });
    expect(unbindProviderOp("w1")).toEqual({ type: "unbindProvider", nodeId: "w1" });
    expect(removeNodeOp("w1")).toEqual({ type: "removeNode", nodeId: "w1" });
  });

  it("the client allowlist is the server's U10 list minus prompt (refine mints it) and never a refused op", () => {
    expect([...CLIENT_OPS].sort()).toEqual(
      [
        "bindProvider",
        "insertNode",
        "moveNode",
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
    for (const refused of [
      "prompt",
      "declassifyHandle",
      "declassifyProjection",
      "bindProjection",
      "setRole",
    ])
      expect(isClientOp({ type: refused } as never)).toBe(false);
    expect(isClientOp(removeNodeOp("x"))).toBe(true);
  });
});

describe("governance rules", () => {
  const appr = (over: Record<string, unknown> = {}) => ({
    status: "pending",
    createdBy: "alice",
    approvers: ["bob", "carol"],
    votes: [] as { approver: string }[],
    ...over,
  });

  it("only a LISTED approver other than the creator, on a pending approval they have not voted on, may vote", () => {
    expect(canVote(appr(), "bob")).toBe(true);
    expect(canVote(appr(), "alice")).toBe(false); // the creator, even if listed
    expect(canVote(appr({ approvers: ["alice", "bob"] }), "alice")).toBe(false);
    expect(canVote(appr(), "mallory")).toBe(false); // not an approver
    expect(canVote(appr({ approvers: [] }), "bob")).toBe(false); // empty = nobody
    expect(canVote(appr({ status: "approved" }), "bob")).toBe(false);
    expect(canVote(appr({ status: "superseded" }), "bob")).toBe(false);
    expect(canVote(appr({ votes: [{ approver: "bob" }] }), "bob")).toBe(false);
    expect(canVote(appr(), "")).toBe(false);
  });

  it("opt-out (selfApprovalAllowed) mirrors the server: the creator may vote, an empty list means anyone", () => {
    expect(canVote(appr(), "alice", true)).toBe(false); // alice is not LISTED: the list still gates
    expect(canVote(appr({ approvers: ["alice", "bob"] }), "alice", true)).toBe(true);
    expect(canVote(appr({ approvers: [] }), "carol", true)).toBe(true);
    expect(canVote(appr(), "mallory", true)).toBe(false); // a non-empty list still gates
    expect(
      canVote(appr({ votes: [{ approver: "alice" }], approvers: ["alice"] }), "alice", true)
    ).toBe(false);
    expect(canVote(appr({ status: "approved" }), "bob", true)).toBe(false);
    expect(canVote(appr({ approvers: [] }), "bob", false)).toBe(false); // default stays strict
  });

  it("approvers are chosen from everyone but the asker, and one other person is required", () => {
    const users = [{ id: "alice" }, { id: "bob" }, { id: "carol" }];
    expect(approverChoices(users, "alice").map((u) => u.id)).toEqual(["bob", "carol"]);
    expect(hasOtherApprover([], "alice")).toBe(false);
    expect(hasOtherApprover(["alice"], "alice")).toBe(false);
    expect(hasOtherApprover(["alice", "bob"], "alice")).toBe(true);
  });

  it("a quorum is at least 1 and never more than the approvers named", () => {
    expect(clampQuorum(0, 2)).toBe(1);
    expect(clampQuorum(5, 2)).toBe(2);
    expect(clampQuorum(2, 0)).toBe(1);
    expect(clampQuorum(Number.NaN, 3)).toBe(1);
  });
});

describe("an Experience is addressable by the helpers", () => {
  it("accepts the stored shape (type-level: this compiles)", () => {
    const e = { root } as unknown as Experience;
    expect(findNode(e.root, "w1")?.id).toBe("w1");
  });
});
