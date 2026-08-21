import type { LocalizedValue } from "@genui/i18n";
import { describe, expect, it } from "vitest";
import { type Blueprint, type LayoutNode, mergeThreePlane } from "./blueprint.js";
import { localizationMergeConflicts } from "./localization-merge.js";

const msg = (key: string, defaultMessage: string): LocalizedValue => ({
  kind: "localized",
  key,
  defaultMessage,
});

/** A tree of widgets, each `[nodeId, title]`. */
function tree(...widgets: [string, LocalizedValue | string][]): LayoutNode {
  return {
    id: "root",
    order: "U",
    kind: "container",
    direction: "grid",
    span: 12,
    children: widgets.map(([id, title]) => ({
      id,
      order: "G",
      kind: "widget" as const,
      span: 6,
      component: { name: "metric_card", version: "1.0.0" },
      props: { title },
    })),
  } as LayoutNode;
}

describe("one key meaning two things", () => {
  it("is a conflict, and says which branch said what", () => {
    // The case §37 names and every plane merges cleanly: different node ids, no
    // file touched, and a blueprint where "customer" means two things.
    const ours = tree(["a", msg("entity.customer", "Customer")]);
    const theirs = tree(["b", msg("entity.customer", "Account")]);
    const merged = tree(
      ["a", msg("entity.customer", "Customer")],
      ["b", msg("entity.customer", "Account")]
    );

    const conflicts = localizationMergeConflicts(ours, theirs, merged);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].key).toBe("entity.customer");
    expect(conflicts[0].sides).toEqual(
      expect.arrayContaining([
        { nodeId: "a", message: "Customer", from: "ours" },
        { nodeId: "b", message: "Account", from: "theirs" },
      ])
    );
  });

  it("is not raised when both sides agree on the words", () => {
    // Two nodes sharing a key with the same text is REUSE — the thing keys
    // exist to provide.
    const ours = tree(["a", msg("entity.customer", "Customer")]);
    const theirs = tree(["b", msg("entity.customer", "Customer")]);
    const merged = tree(
      ["a", msg("entity.customer", "Customer")],
      ["b", msg("entity.customer", "Customer")]
    );
    expect(localizationMergeConflicts(ours, theirs, merged)).toEqual([]);
  });

  it("is not raised for different keys, however different the text", () => {
    // §37: two branches introducing different keys merge to a blueprint
    // containing both. That is the normal case and must stay quiet.
    const ours = tree(["a", msg("dashboard.forecast", "Forecast")]);
    const theirs = tree(["b", msg("dashboard.margin", "Margin")]);
    const merged = tree(
      ["a", msg("dashboard.forecast", "Forecast")],
      ["b", msg("dashboard.margin", "Margin")]
    );
    expect(localizationMergeConflicts(ours, theirs, merged)).toEqual([]);
  });

  it("ignores bare strings, which carry no key to collide", () => {
    const ours = tree(["a", "Customer"]);
    const theirs = tree(["b", "Account"]);
    const merged = tree(["a", "Customer"], ["b", "Account"]);
    expect(localizationMergeConflicts(ours, theirs, merged)).toEqual([]);
  });

  it("does not blame a branch for a use both sides already had", () => {
    // A use present identically on both sides is not what caused the split, and
    // attributing it to one branch would send someone to the wrong diff.
    const shared: [string, LocalizedValue] = ["shared", msg("entity.customer", "Customer")];
    const ours = tree(shared);
    const theirs = tree(shared, ["b", msg("entity.customer", "Account")]);
    const merged = tree(shared, ["b", msg("entity.customer", "Account")]);
    const conflicts = localizationMergeConflicts(ours, theirs, merged);
    expect(conflicts[0].sides.map((s) => s.nodeId)).toEqual(["b"]);
  });
});

describe("wired into the merge, not merely written", () => {
  function bp(layout: LayoutNode): Blueprint {
    return {
      blueprintId: "bp1",
      versionHash: "v",
      parents: [],
      layout,
      providers: {},
      vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
      meta: { author: "u", createdAt: "2026-01-01T00:00:00Z", sourceKind: "prompt" },
    } as Blueprint;
  }

  it("reports a real conflict from a real three-plane merge", () => {
    // A check nobody calls protects nothing — asserted through mergeThreePlane
    // rather than by calling the detector directly.
    const base = tree();
    const ours = tree(["a", msg("entity.customer", "Customer")]);
    const theirs = tree(["b", msg("entity.customer", "Account")]);

    const result = mergeThreePlane(bp(base), bp(ours), bp(theirs));
    const conflict = result.conflicts.find((c) => c.kind === "message/message");
    expect(conflict).toBeDefined();
    expect(conflict?.ref).toBe("entity.customer");
    expect(conflict?.detail).toMatch(/means two different things/);
  });

  it("stays silent on a merge with no localization problem", () => {
    const base = tree();
    const ours = tree(["a", msg("dashboard.forecast", "Forecast")]);
    const theirs = tree(["b", msg("dashboard.margin", "Margin")]);
    const result = mergeThreePlane(bp(base), bp(ours), bp(theirs));
    expect(result.conflicts.filter((c) => c.kind === "message/message")).toEqual([]);
  });
});
