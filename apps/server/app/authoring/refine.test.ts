import type { EditIntent } from "@genui/shared";
import { type Experience, findNode, replay } from "@loomwork/ui-core";
import { genesis } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import { describe, expect, it } from "vitest";
import { reduceAuthoringOp } from "../flows/apply-authoring-operation/flow";
import { insert, widget } from "../services/authoringFixtures.test-support";
import { authorOpRefusal } from "./ops";
import { isValidOrderKey } from "./orderKeys";
import { describeExperience, materializeExperienceEdits } from "./refine";

function base(): Experience {
  let exp = seal(
    genesis({
      experienceId: "bp_r",
      intent: { objective: "r", source: "user" },
      meta: { author: "alice", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
    })
  );
  for (const op of [
    insert("root", widget("w1", "V", { label: { key: "Revenue", fallback: "Revenue" } })),
    insert("root", widget("w2", "W")),
  ]) {
    const r = reduceAuthoringOp({ base: exp, op });
    if (!r.ok) throw new Error(r.finding.message);
    exp = seal(r.experience);
  }
  return exp;
}

const ok = (edits: EditIntent[], author = "alice") => {
  const r = materializeExperienceEdits(base(), edits, author);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

describe("materializeExperienceEdits (loom-ui ops, salted order keys)", () => {
  it("add -> insertNode of an UNBOUND semantic node with a salted key after the siblings", () => {
    const [op] = ok([{ op: "add", parent: "root", component: "bar_chart", title: "By region" }]);
    expect(op?.type).toBe("insertNode");
    const node = (op as { node: { type: string; label: unknown; order: string } }).node;
    expect(node).toMatchObject({
      type: "bar_chart",
      label: { key: "By region", fallback: "By region" },
    });
    expect(isValidOrderKey(node.order)).toBe(true);
    expect(node.order > "W").toBe(true);
    // The salt is the author: bob's key differs from alice's.
    const [bob] = ok([{ op: "add", parent: "root", component: "bar_chart" }], "bob");
    const [alice] = ok([{ op: "add", parent: "root", component: "bar_chart" }], "alice");
    expect((bob as { node: { order: string } }).node.order).not.toBe(
      (alice as { node: { order: string } }).node.order
    );
  });

  it("an unknown component falls back to metric_card, as before", () => {
    const [op] = ok([{ op: "add", parent: "root", component: "gauge" }]);
    expect((op as { node: { type: string } }).node.type).toBe("metric_card");
  });

  it("setTitle is setLabel on a semantic node and setTitle on a container", () => {
    const ops = ok([
      { op: "setTitle", node: "w1", title: "Sales" },
      { op: "setTitle", node: "root", title: "Overview" },
    ]);
    expect(ops.map((o) => o.type)).toEqual(["setLabel", "setTitle"]);
  });

  it("mints ids and keys against the tree INCLUDING earlier edits of the same turn", () => {
    const ops = ok([
      { op: "addContainer", parent: "root", direction: "row" },
      { op: "add", parent: "root", component: "metric_card" },
      { op: "remove", node: "w2" },
      { op: "move", node: "w1", parent: "root" },
    ]);
    const ids = ops.flatMap((o) => (o.type === "insertNode" ? [o.node.id] : []));
    expect(new Set(ids).size).toBe(ids.length);
    // The whole turn replays onto the base and is a valid Experience.
    const folded = replay(base(), ops);
    expect(folded.ok).toBe(true);
    if (folded.ok) expect(findNode(folded.value.root, "w2")).toBeUndefined();
  });

  it("only mints ops an author may send", () => {
    const ops = ok([
      { op: "addContainer", parent: "root", direction: "grid" },
      { op: "add", parent: "root", component: "status_card", role: "why" },
      { op: "remove", node: "w2" },
    ]);
    for (const op of ops) expect(authorOpRefusal(op)).toBeUndefined();
  });

  it("fails the whole turn with the exact reason", () => {
    for (const [edit, text] of [
      [{ op: "add", parent: "nope", component: "metric_card" }, "not a container"],
      [{ op: "add", parent: "w1", component: "metric_card" }, "not a container"],
      [{ op: "remove", node: "ghost" }, "edit #0 (remove)"],
      [{ op: "setTitle", node: "ghost", title: "x" }, "not found"],
      [{ op: "move", node: "w1", parent: "w2" }, "not a container"],
    ] as Array<[EditIntent, string]>) {
      const r = materializeExperienceEdits(base(), [edit], "alice");
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(text);
    }
    const empty = materializeExperienceEdits(base(), [], "alice");
    expect(empty).toEqual({ ok: false, error: "no edits produced" });
  });
});

describe("describeExperience", () => {
  it("lists the ids the model must target, with bound state and no provider detail", () => {
    const text = describeExperience(base());
    expect(text).toContain("- root [container grid span=12]");
    expect(text).toContain('- w1 [metric_card span=6] "Revenue" unbound');
    expect(text).not.toMatch(/toolName|scriptRef/);
  });
});
