import { type ContainerNode, type Experience, type Operation, genesis } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import { describe, expect, it } from "vitest";
import { isValidOrderKey, saltClientOrder, saltedKeyAt } from "./orderKeys";

const w = (id: string, order: string) => ({
  id,
  order,
  kind: "semantic" as const,
  span: 6,
  type: "note",
  typeVersion: "1.0.0",
  props: {},
});
const base = (children: ContainerNode["children"]): Experience =>
  seal(
    genesis({
      experienceId: "bp_salt",
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
      root: { id: "root", order: "a", kind: "container", direction: "grid", span: 12, children },
    })
  );
const insert = (id: string, order: string): Operation => ({
  type: "insertNode",
  parentId: "root",
  node: w(id, order),
});
const orderOf = (op: Operation): string =>
  op.type === "insertNode" ? op.node.order : op.type === "moveNode" ? op.newOrder : "";

describe("saltedKeyAt", () => {
  const sib = [
    { id: "a", order: "a0" },
    { id: "b", order: "c0" },
  ];
  it("keeps the hinted position: strictly between the siblings around the hint", () => {
    const k = saltedKeyAt("b0", sib, "alice");
    expect(k > "a0" && k < "c0").toBe(true);
    expect(isValidOrderKey(k)).toBe(true);
  });
  it("an append hint lands after the last sibling; a prepend hint before the first", () => {
    expect(saltedKeyAt("d0", sib, "alice") > "c0").toBe(true);
    expect(saltedKeyAt("0", sib, "alice") < "a0").toBe(true);
  });
  it("two authors with the SAME hint mint different keys; one author is deterministic", () => {
    const a = saltedKeyAt("d0", sib, "alice");
    expect(a).not.toBe(saltedKeyAt("d0", sib, "bob"));
    expect(a).toBe(saltedKeyAt("d0", sib, "alice"));
  });
  it("falls back to the hint when no key fits strictly below the first sibling", () => {
    // nothing valid sorts below "0": the result is the verified fallback, never a key out of bounds
    const k = saltedKeyAt("-", [{ id: "a", order: "0" }], "alice");
    expect(k).toBe("-");
  });
  it("every minted key is strictly between its neighbours (many hints)", () => {
    const keys = ["1", "A", "a0", "b", "zz"];
    const s = keys.map((order, i) => ({ id: `n${i}`, order }));
    for (const hint of ["0", "5", "A5", "a", "a1", "b0", "z", "zzz"]) {
      const k = saltedKeyAt(hint, s, "alice");
      if (k === hint) continue; // the verified fallback
      const prev = keys.filter((x) => x <= hint).pop();
      const next = keys.find((x) => x > hint);
      expect(prev === undefined || k > prev, hint).toBe(true);
      expect(next === undefined || k < next, hint).toBe(true);
    }
  });
});

describe("saltClientOrder", () => {
  const e = base([w("p", "a0"), w("q", "c0")]);
  it("re-mints insertNode.node.order, keeping the position", () => {
    const out = saltClientOrder(insert("n", "b0"), e, "alice");
    expect(orderOf(out)).not.toBe("b0");
    expect(orderOf(out) > "a0" && orderOf(out) < "c0").toBe(true);
  });
  it("re-mints moveNode.newOrder against the destination's siblings, excluding the moved node", () => {
    const out = saltClientOrder(
      { type: "moveNode", nodeId: "p", newParentId: "root", newOrder: "d0" },
      e,
      "alice"
    );
    // without p: the only sibling is q (c0), so the key lands after it
    expect(orderOf(out) > "c0").toBe(true);
    expect(orderOf(out)).not.toBe("d0");
  });
  it("leaves other ops and a non-container destination untouched", () => {
    const set: Operation = { type: "setPlacement", nodeId: "p", span: 3 };
    expect(saltClientOrder(set, e, "alice")).toBe(set);
    const bad: Operation = { ...insert("n", "b0"), parentId: "nope" } as Operation;
    expect(saltClientOrder(bad, e, "alice")).toBe(bad);
  });
});
