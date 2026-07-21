import { describe, expect, it } from "vitest";
import { topoWaves } from "./executor";
import { selectWaves } from "../compose/manifest";
import type { ManifestNode } from "../compose/manifest";

const n = (id: string, dependsOn: string[] = []) => ({ id, dependsOn });

describe("topoWaves", () => {
  it("orders independent nodes into a single wave", () => {
    const waves = topoWaves([n("a"), n("b"), n("c")]);
    expect(waves).toHaveLength(1);
    expect(waves[0].map((x) => x.id).sort()).toEqual(["a", "b", "c"]);
  });

  it("places a dependent node in a later wave than its dependency", () => {
    const waves = topoWaves([n("b", ["a"]), n("a"), n("c", ["b"])]);
    expect(waves.map((w) => w.map((x) => x.id))).toEqual([["a"], ["b"], ["c"]]);
  });

  it("treats a dependency outside the node set as already satisfied", () => {
    const waves = topoWaves([n("b", ["external"])]);
    expect(waves).toEqual([[{ id: "b", dependsOn: ["external"] }]]);
  });

  it("degrades a dependency cycle to one final wave rather than looping", () => {
    const waves = topoWaves([n("a", ["b"]), n("b", ["a"])]);
    expect(waves).toHaveLength(1);
    expect(waves[0].map((x) => x.id).sort()).toEqual(["a", "b"]);
  });
});

// selectWaves now delegates its ordering to topoWaves — guard the reused behaviour.
describe("selectWaves parity", () => {
  const mk = (id: string, dependsOn: string[]): ManifestNode => ({
    id,
    componentId: id,
    componentType: "data_table",
    outputHandle: `OPQ_${id}`,
    tool: "t",
    params: {},
    dependsOn,
    expectedSchemaHash: "",
    reshape: {},
    priority: "P1",
  });

  it("selects a node's transitive dependency closure, dependency-first", () => {
    const manifest = { nodes: [mk("root", ["dep"]), mk("dep", []), mk("unrelated", [])] };
    const waves = selectWaves(manifest, ["OPQ_root"]);
    const ids = waves.map((w) => w.map((x) => x.id));
    expect(ids).toEqual([["dep"], ["root"]]); // unrelated excluded — not in the closure
  });
});
