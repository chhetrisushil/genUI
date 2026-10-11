import { describe, expect, it } from "vitest";
import { legacyHashOf } from "../authoringPlan";
import { scenarios } from "./fixtures.test-support";
import { scenarioHistory } from "./legacySeed.test-support";
import { type LegacyBlueprint, hashLegacyBlueprint, legacyStableStringify } from "./model";

// The seed addresses every legacy version with a COPY of the old content address (`hashOf` in the
// fixtures). A copy can drift from the real thing and the whole migration corpus would then be
// addressed by an algorithm nobody runs: pin it to the real `hashBlueprint` of the legacy store.
describe("the seed's legacy content address IS the real legacy hashBlueprint", () => {
  it("agrees on every scenario's genesis and every op result, and with the migration's own recompute", async () => {
    const { applyLegacyOperation } = await import("./apply");
    let checked = 0;
    for (const s of scenarios) {
      const { genesis, ops } = scenarioHistory(s.name, "bp_prov");
      let cur = genesis;
      const seen = [genesis];
      for (const op of ops) {
        const r = applyLegacyOperation(cur, op);
        if (!r.ok) break;
        cur = { ...r.value, versionHash: "" };
        seen.push(cur);
      }
      for (const bp of seen) {
        const real = hashLegacyBlueprint({ ...bp, versionHash: "" });
        expect(legacyHashOf({ ...bp, versionHash: "" }), s.name).toBe(real);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("the seed's stamp (`hashOf`) equals hashBlueprint on the corpus", async () => {
    const { hashOf } = await import("./fixtures.test-support");
    for (const s of scenarios) {
      const bp = scenarioHistory(s.name, "bp_prov").genesis;
      expect(hashOf(bp), s.name).toBe(hashLegacyBlueprint({ ...bp, versionHash: "" }));
    }
  });
});

// ── Golden pins: an INDEPENDENT oracle ───────────────────────────────────────────────────────────
// The tests above compare the seed's copy with `hashLegacyBlueprint`, itself the vendored function, so
// they cannot catch the vendored code drifting. These literals were computed with the PRE-E1 code
// (`hashBlueprint` in store/blueprints.ts + `stableStringify`/`blueprintArtifact` in @genui/shared at
// fb0cc24, the D1c head) over the fixed inputs below. A change to either legacy function that moves
// one of them has moved a `v_` address that live databases already hold.
const GOLDEN_INPUTS: Record<string, unknown> = {
  minimal: {
    blueprintId: "bp_a",
    versionHash: "",
    parents: [],
    layout: {
      id: "root",
      order: "a0",
      kind: "container",
      direction: "column",
      span: 12,
      children: [],
    },
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "u", createdAt: "2026-01-01T00:00:00.000Z", sourceKind: "human" },
  },
  nestedKeyOrder: {
    vocabularyFloor: { components: [{ version: "1.2.0", name: "Chart" }], minSdkVersion: "1.1.0" },
    providers: {
      h_z: {
        outputShapeHash: "s",
        opaqueHandle: "h_z",
        cachePolicy: { scope: "principal", ttlSeconds: 30 },
        reshaping: { scriptRef: "r", engine: "JSONPath" },
        executionGraph: [
          {
            idempotent: true,
            dependsOn: [],
            arguments: { z: 1, a: { y: 2, b: [{ q: 1, p: 2 }] } },
            toolSchemaHash: "th",
            toolVersion: "1",
            toolName: "t",
            stepId: "s1",
          },
        ],
      },
      h_a: {
        opaqueHandle: "h_a",
        outputShapeHash: "s2",
        cachePolicy: { ttlSeconds: 0, scope: "global" },
        reshaping: { engine: "QuickJS", scriptRef: "r2" },
        executionGraph: [],
      },
    },
    layout: {
      children: [
        {
          props: { title: "T", opts: { z: true, a: null } },
          component: { version: "1.2.0", name: "Chart" },
          span: 6,
          kind: "widget",
          order: "a1",
          id: "w1",
          binding: { priority: "P0", opaqueHandle: "h_z" },
        },
      ],
      gap: 8,
      span: 12,
      direction: "row",
      kind: "container",
      order: "a0",
      id: "root",
    },
    parents: ["v_b", "v_a"],
    versionHash: "",
    blueprintId: "bp_n",
    meta: { sourceKind: "human", createdAt: "x", author: "y" },
  },
  nonAscii: {
    blueprintId: "bp_ü",
    versionHash: "",
    parents: ["v_a"],
    layout: {
      id: "root",
      order: "a0",
      kind: "container",
      direction: "grid",
      span: 12,
      children: [
        {
          id: "w",
          order: "a0",
          kind: "widget",
          span: 4,
          component: { name: "Text", version: "1.0.0" },
          props: { text: 'Größe — 日本語 😀 \u0000 "q" \\ é' },
        },
      ],
    },
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "é", createdAt: "c", sourceKind: "human" },
  },
  metaAndHashIgnored: {
    blueprintId: "bp_a",
    versionHash: "v_ignored",
    parents: [],
    layout: {
      id: "root",
      order: "a0",
      kind: "container",
      direction: "column",
      span: 12,
      children: [],
    },
    providers: {},
    vocabularyFloor: { minSdkVersion: "1.0.0", components: [] },
    meta: { author: "someone else", createdAt: "2030-01-01", sourceKind: "agent" },
  },
};
const GOLDEN_HASHES: Record<string, string> = {
  minimal: "v_5126217a519246f1ec7e4369854616675212c915",
  nestedKeyOrder: "v_bba41c09edc313668005c545903190ab128ee922",
  nonAscii: "v_42db36df59af2c8992cee51627ab4615672edd76",
  // meta and versionHash are not part of the artifact: same address as `minimal`.
  metaAndHashIgnored: "v_5126217a519246f1ec7e4369854616675212c915",
};

describe("golden pins: hashLegacyBlueprint / legacyStableStringify reproduce the pre-E1 literals", () => {
  for (const [name, hash] of Object.entries(GOLDEN_HASHES)) {
    it(`${name} -> ${hash}`, () => {
      expect(hashLegacyBlueprint(GOLDEN_INPUTS[name] as LegacyBlueprint)).toBe(hash);
    });
  }

  it("legacyStableStringify: recursively key-sorted, arrays keep order, non-ASCII verbatim", () => {
    expect(
      legacyStableStringify({ z: 1, a: { y: [{ q: 1, p: "é" }, 3], b: null }, m: '日本 "x"' })
    ).toBe('{"a":{"b":null,"y":[{"p":"é","q":1},3]},"m":"日本 \\"x\\"","z":1}');
  });
});
