import { describe, expect, it } from "vitest";
import {
  type LegacyData,
  type LineageRow,
  type OpRow,
  type VersionRow,
  analyse,
  isLegacyHash,
  legacyHashOf,
} from "./authoringPlan";
import { container, draft, stamp, widget } from "./legacy/fixtures.test-support";
import type { LegacyBlueprint } from "./legacy/model";

const T0 = Date.UTC(2026, 9, 1);
let n = 0;
const at = () => new Date(T0 + ++n * 1000);

const row = (bp: LegacyBlueprint): VersionRow => ({
  versionHash: bp.versionHash,
  blueprintId: bp.blueprintId,
  parents: bp.parents,
  layout: bp.layout,
  providers: bp.providers,
  vocabularyFloor: bp.vocabularyFloor,
  meta: bp.meta,
  createdAt: at(),
});
const lineage = (id: string, genesis: string, extra: Partial<LineageRow> = {}): LineageRow => ({
  id,
  title: id,
  ownerId: "alice",
  genesisVersion: genesis,
  headVersion: genesis,
  forkedFrom: null,
  sourceKind: "prompt",
  createdAt: at(),
  ...extra,
});
const op = (lineageId: string, seq: number, base: string, result: string): OpRow => ({
  id: `${lineageId}-${seq}`,
  blueprintId: lineageId,
  seq,
  baseVersion: base,
  resultVersion: result,
  op: { type: "removeNode", nodeId: "x" },
  author: "alice",
  createdAt: at(),
});
const world = (vs: LegacyBlueprint[], ls: LineageRow[], ops: OpRow[] = []): LegacyData => ({
  versions: new Map(vs.map((v) => [v.versionHash, row(v)])),
  lineages: new Map(ls.map((l) => [l.id, l])),
  ops: ops.reduce(
    (m, o) => m.set(o.blueprintId, [...(m.get(o.blueprintId) ?? []), o]),
    new Map<string, OpRow[]>()
  ),
});
const tree = (...ids: string[]) =>
  container(
    "root",
    "U",
    ids.map((id, i) => widget(id, String.fromCharCode(71 + i)))
  );

describe("analyse", () => {
  it("knows legacy lineages from new-world ones (a sha256 genesis is never touched)", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "L" }));
    const a = analyse(
      world([g], [lineage("L", g.versionHash), lineage("N", `sha256:${"a".repeat(64)}`)]),
      new Map()
    );
    expect(a.legacyLineages).toEqual(["L"]);
    expect(a.newWorld).toEqual(["N"]);
    expect(isLegacyHash(g.versionHash)).toBe(true);
    expect(isLegacyHash(`sha256:${"a".repeat(64)}`)).toBe(false);
  });

  it("U5: a fork's version is OWNED by the fork, though the old applyOp stored the parent's id on it", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "P" }));
    const p1 = stamp({ ...g, parents: [g.versionHash], layout: tree("a", "b") });
    // the fork's first op: stored blueprint id stays "P"
    const c1 = stamp({ ...g, parents: [g.versionHash], layout: tree("a", "c") });
    const a = analyse(
      world(
        [g, p1, c1],
        [
          lineage("P", g.versionHash, { headVersion: p1.versionHash }),
          lineage("C", g.versionHash, { forkedFrom: g.versionHash, headVersion: c1.versionHash }),
        ],
        [op("P", 0, g.versionHash, p1.versionHash), op("C", 0, g.versionHash, c1.versionHash)]
      ),
      new Map()
    );
    expect(a.owner.get(g.versionHash)).toBe("P"); // the barrier stays the parent's
    expect(a.owner.get(p1.versionHash)).toBe("P");
    expect(a.owner.get(c1.versionHash)).toBe("C"); // CORRECTED: not the stored "P"
    expect(a.familyOf.get("C")).toBe(a.familyOf.get("P"));
    expect(a.titleOf("C")).toBe("P"); // intent: the FAMILY ROOT's title
  });

  it("two lineages whose ops made the SAME hash: the earlier owns it and the other is reported", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "P" }));
    const same = stamp({ ...g, parents: [g.versionHash], layout: tree("a", "b") });
    const a = analyse(
      world(
        [g, same],
        [lineage("P", g.versionHash), lineage("C", g.versionHash, { forkedFrom: g.versionHash })],
        [op("P", 0, g.versionHash, same.versionHash), op("C", 0, g.versionHash, same.versionHash)]
      ),
      new Map()
    );
    expect(a.owner.get(same.versionHash)).toBe("P");
    expect(a.sharedOwners.get(same.versionHash)).toEqual(["C"]);
  });

  it("a no-op record (base == result) owns nothing", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "P" }));
    const a = analyse(
      world([g], [lineage("P", g.versionHash)], [op("P", 0, g.versionHash, g.versionHash)]),
      new Map()
    );
    expect(a.owner.get(g.versionHash)).toBe("P");
    expect(a.sharedOwners.size).toBe(0);
  });

  it("converts parents first, deterministically, and flags a missing parent and what hangs off it", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "P" }));
    const v1 = stamp({ ...g, parents: [g.versionHash], layout: tree("a", "b") });
    const v2 = stamp({ ...v1, parents: [v1.versionHash], layout: tree("a", "b", "c") });
    const orphan = stamp({ ...g, parents: [`v_${"0".repeat(40)}`], layout: tree("z") });
    const child = stamp({ ...orphan, parents: [orphan.versionHash], layout: tree("z", "y") });
    const a = analyse(world([v2, g, v1, orphan, child], [lineage("P", g.versionHash)]), new Map());
    expect(a.toConvert).toEqual([g.versionHash, v1.versionHash, v2.versionHash]);
    expect(a.unresolved.get(orphan.versionHash)?.code).toBe("parent-missing");
    expect(a.unresolved.has(child.versionHash)).toBe(true);
  });

  it("an already-converted version is neither converted again nor a blocker for its children", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "P" }));
    const v1 = stamp({ ...g, parents: [g.versionHash], layout: tree("a", "b") });
    const a = analyse(
      world([g, v1], [lineage("P", g.versionHash)]),
      new Map([[g.versionHash, { newHash: "sha256:x", lineageId: "P" }]])
    );
    expect(a.toConvert).toEqual([v1.versionHash]);
  });

  it("re-keys invalid order keys per FAMILY (order preserved) and a family spans a fork", () => {
    const bad = (k: string) => widget(k, k);
    const g = stamp(
      draft(container("root", "U", [bad("a-b"), widget("w", "G")]), { blueprintId: "P" })
    );
    const f = stamp({
      ...g,
      parents: [g.versionHash],
      blueprintId: "P",
      layout: container("root", "U", [widget("w", "G"), bad("a_c")]),
    });
    const a = analyse(
      world(
        [g, f],
        [
          lineage("P", g.versionHash),
          lineage("C", g.versionHash, { forkedFrom: g.versionHash, headVersion: f.versionHash }),
        ],
        [op("C", 0, g.versionHash, f.versionHash)]
      ),
      new Map()
    );
    const fam = a.familyOf.get("P") as string;
    expect(a.familyOf.get("C")).toBe(fam);
    const m = a.remaps.get(fam)?.map as ReadonlyMap<string, string>;
    expect([...m.keys()].sort()).toEqual(["a-b", "a_c"]);
    // strictly order preserving: "G" < "a-b" < "a_c" in JS order, and so are their new keys
    expect((m.get("a-b") as string) > "G").toBe(true);
    expect((m.get("a_c") as string) > (m.get("a-b") as string)).toBe(true);
  });

  it("a persisted remap is authoritative (a later run never recomputes it)", () => {
    const g = stamp(draft(container("root", "U", [widget("a", "a-b")]), { blueprintId: "P" }));
    const a = analyse(
      world([g], [lineage("P", g.versionHash)]),
      new Map(),
      new Map([["P", new Map([["a-b", "ZZ"]])]])
    );
    expect(a.remaps.get("P")?.map.get("a-b")).toBe("ZZ");
  });

  it("a key that cannot be re-keyed order-preservingly marks its FAMILY unrepresentable", () => {
    // "!" sorts below "0", and "0" is the smallest valid key: nothing fits between them
    const g = stamp(draft(container("root", "0", [widget("a", "!")]), { blueprintId: "P" }));
    const a = analyse(world([g], [lineage("P", g.versionHash)]), new Map());
    expect(a.unrepresentable.get("P")).toEqual(["!"]);
  });
});

describe("legacyHashOf", () => {
  it("is the old content address, and a changed row no longer matches it (tamper check)", () => {
    const g = stamp(draft(tree("a"), { blueprintId: "P" }));
    expect(legacyHashOf(g)).toBe(g.versionHash);
    expect(legacyHashOf({ ...g, layout: tree("a", "evil") })).not.toBe(g.versionHash);
  });
});
