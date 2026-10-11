import { type Experience, replay } from "@loom-ui/core";
import { mintVersionHash } from "@loom-ui/core/log";
import { describe, expect, it } from "vitest";
import { authoringCatalogFor } from "../../../authoring/catalog";
import { synthesizeIntent } from "../../../authoring/intent";
import {
  type Scenario,
  builtinSpec,
  container,
  draft,
  historyOf,
  scenarios,
  stamp,
  widget,
} from "./fixtures.test-support";
import { blockingFindings, blueprintToExperience, opToOperations } from "./forward";
// apps/server/app/store/migrations/legacy/forward.test.ts
import { type LegacyBlueprint, type LegacyOperation, legacyBlueprintArtifact } from "./model";
import { buildOrderKeyRemap, layoutOrderKeys, operationOrderKeys } from "./orderKeys";
import { proveIdentity } from "./roundtrip";

class Skip extends Error {}
const INTENT = synthesizeIntent("Fixture blueprint");

function optionsOf(s: Scenario, versions: LegacyBlueprint[], ops: LegacyOperation[]) {
  if (s.remapOrderKeys !== true) return { ownerId: s.ownerId };
  const keys = new Set<string>();
  for (const v of [...versions, ...(s.extra ?? [])]) layoutOrderKeys(v.layout, keys);
  for (const op of ops) operationOrderKeys(op, keys);
  const r = buildOrderKeyRemap(keys);
  expect(r.unrepresentable).toEqual([]);
  expect(r.map.size).toBeGreaterThan(0);
  return { ownerId: s.ownerId, orderKeys: r.map };
}

describe("golden corpus: old -> Experience -> old", () => {
  it("covers every shape the plan lists", () => {
    const names = scenarios.map((s) => s.name);
    for (const must of [
      "genesis-only",
      "ingest-ir-tree",
      "bound-builtin-reshaper",
      "inline-quickjs-script",
      "multi-step-provider-with-templates",
      "setprops-with-and-without-title",
      "prompt-op-with-materialized-primitives",
      "fork-barrier-and-merge-rows",
      "tied-order-keys",
      "tied-order-keys-reorders",
      "non-base-62-order-key-remapped",
      "message-with-params",
      "unknown-component-type",
      "undeclared-prop",
      "empty-title",
    ])
      expect(names).toContain(must);
  });

  for (const s of scenarios) {
    describe(s.name, () => {
      const { versions, ops } = historyOf(s);
      const all = [...versions, ...(s.extra ?? [])];
      const o = optionsOf(s, versions, ops);

      it("every stored version converts, and projects back to itself modulo the closed list", () => {
        const codes = new Set<string>();
        for (const v of all) {
          const p = proveIdentity(v, {
            ...o,
            intent: INTENT,
            parents: v.parents.map((x) => `sha256:${"0".repeat(63)}${x.length % 10}`),
          });
          for (const f of blockingFindings(p.findings)) codes.add(f.code);
          if (s.blocking === undefined) {
            expect(
              p.findings.filter((f) => f.severity === "error"),
              `${s.name}`
            ).toEqual([]);
            expect(p.differences, `${s.name}: ${p.differences.join(",")}`).toEqual([]);
            expect(p.ok).toBe(true);
            // sealed, schema-valid, content-addressed
            expect(p.forward.experience?.versionHash).toMatch(/^sha256:[0-9a-f]{64}$/);
          }
        }
        if (s.blocking !== undefined) {
          // a blocking scenario must actually block somewhere, and with the codes it names
          expect(codes.size, s.name).toBeGreaterThan(0);
          for (const c of s.blocking) expect([...codes], s.name).toContain(c);
        }
      });

      it("the converted Experience validates against the authoring catalogue (no new error classes)", async () => {
        const { validateExperience } = await import("@loom-ui/core");
        for (const v of all) {
          const f = blueprintToExperience(v, { ...o, intent: INTENT });
          if (f.experience === undefined) continue;
          const errs = validateExperience(f.experience, authoringCatalogFor(s.ownerId), "web")
            .findings.filter((x) => x.severity === "error")
            .map((x) => x.code);
          // The authoring-only noise: an unbound draft is fine (binding is optional here).
          expect(errs, `${s.name}`).not.toContain("missing-binding");
          if (s.blocking === undefined) expect(errs, s.name).toEqual([]);
        }
      });

      if (!s.snapshotOnly) {
        it("replay(F(genesis), F(ops)) reproduces F(version) at every op record", () => {
          const hashes = new Map<string, string>();
          const intent = INTENT;
          const fOf = (v: LegacyBlueprint): Experience => {
            const r = blueprintToExperience(v, {
              ...o,
              intent,
              parents: v.parents.map((x) => hashes.get(x) ?? x),
            });
            if (r.experience === undefined) {
              expect(s.blocking, `${s.name}: unconvertible snapshot`).toBeDefined();
              throw new Skip();
            }
            const e = r.experience;
            hashes.set(v.versionHash, e.versionHash);
            return e;
          };
          try {
            let prevBp = versions[0] as LegacyBlueprint;
            let prev = fOf(prevBp);
            for (let i = 0; i < ops.length; i++) {
              const nextBp = versions[i + 1] as LegacyBlueprint;
              const conv = opToOperations(ops[i], prevBp, o);
              const expected = fOf(nextBp);
              if (conv.ops.length === 0) {
                expect(nextBp.versionHash).toBe(prevBp.versionHash);
              } else {
                const res = replay(prev, conv.ops, { legacyBind: true });
                expect(
                  res.ok,
                  `${s.name} op #${i} ${ops[i]?.type}: ${res.ok ? "" : res.finding.message}`
                ).toBe(true);
                if (!res.ok) return;
                expect(mintVersionHash(res.value), `${s.name} op #${i} ${ops[i]?.type}`).toBe(
                  expected.versionHash
                );
              }
              prevBp = nextBp;
              prev = expected;
            }
          } catch (e) {
            if (!(e instanceof Skip)) throw e;
          }
        });
      }
    });
  }
});

describe("blueprintToExperience", () => {
  it("never throws, whatever it is handed", () => {
    for (const junk of [undefined, null, 1, "x", {}, { layout: 1 }, []]) {
      const r = blueprintToExperience(junk, { intent: INTENT });
      expect(r.experience).toBeUndefined();
      expect(r.findings.map((f) => f.code)).toEqual(["malformed-blueprint"]);
    }
  });

  it("uses the owning lineage id, not the stored blueprintId (U5)", () => {
    const bp = draft(container("root", "U", [widget("a", "G")]), { blueprintId: "parent" });
    const r = blueprintToExperience(bp, { intent: INTENT, experienceId: "child" });
    expect(r.experience?.experienceId).toBe("child");
    expect(r.sidecar?.blueprintId).toBe("parent");
  });

  it("is deterministic and the intent is inside the hash", () => {
    const bp = draft(container("root", "U", [widget("a", "G")]));
    const a = blueprintToExperience(bp, { intent: INTENT });
    const b = blueprintToExperience(bp, { intent: INTENT });
    const c = blueprintToExperience(bp, { intent: synthesizeIntent("Other") });
    expect(a.experience?.versionHash).toBe(b.experience?.versionHash);
    expect(c.experience?.versionHash).not.toBe(a.experience?.versionHash);
  });

  it("gives the Experience an empty types floor and keeps the old floor in the sidecar (U7)", () => {
    const bp = draft(container("root", "U", []), {
      vocabularyFloor: {
        minSdkVersion: "1.2.3",
        components: [{ name: "metric_card", version: "1.0.0" }],
      },
    });
    const r = blueprintToExperience(bp, { intent: INTENT });
    expect(r.experience?.vocabularyFloor).toEqual({ types: [] });
    expect(r.sidecar?.vocabularyFloor.minSdkVersion).toBe("1.2.3");
    expect(proveIdentity(bp, { intent: INTENT }).ok).toBe(true);
  });

  it("an inline QuickJS source becomes its content address, and the source is returned for the content store", () => {
    const sc = scenarios.find((x) => x.name === "inline-quickjs-script") as Scenario;
    const { versions } = historyOf(sc);
    const last = versions[2] as LegacyBlueprint;
    const r = blueprintToExperience(last, { intent: INTENT });
    const spec = r.experience?.providers.OPQ_s;
    expect(spec?.reshaping.engine).toBe("QuickJS");
    expect(spec?.reshaping.scriptRef).toMatch(/^sha256:/);
    expect(r.scripts.get(spec?.reshaping.scriptRef as string)).toBe(
      (last.providers.OPQ_s as LegacyBlueprint["providers"][string]).reshaping.scriptRef
    );
    expect(spec?.outputCheck).toBe("contract");
  });

  it("a built-in reshaper becomes Named <terminal tool>|<widget type>", () => {
    const sc = scenarios.find((x) => x.name === "multi-step-provider-with-templates") as Scenario;
    const last = historyOf(sc).versions.at(-1) as LegacyBlueprint;
    const spec = blueprintToExperience(last, { intent: INTENT }).experience?.providers.OPQ_m;
    expect(spec?.reshaping).toEqual({ engine: "Named", scriptRef: "inventory.levels|data_table" });
    expect(spec?.executionGraph.map((s) => s.stepId)).toEqual(["s0", "s1"]);
    expect(spec?.executionGraph[1]?.arguments.skus).toBe("{{steps.s0.output.rows}}");
  });

  it("params are refused unless the loss is accepted, and then reported", () => {
    const sc = scenarios.find((x) => x.name === "message-with-params") as Scenario;
    const refused = blueprintToExperience(sc.genesis, { intent: INTENT });
    expect(blockingFindings(refused.findings).map((f) => f.code)).toContain(
      "message-params-unsupported"
    );
    const accepted = blueprintToExperience(sc.genesis, { intent: INTENT, acceptParamLoss: true });
    expect(blockingFindings(accepted.findings)).toEqual([]);
    expect(accepted.droppedParams).toEqual([
      { nodeId: "a", where: 'prop "title"', params: { n: { value: 3 } } },
    ]);
    expect(accepted.findings.map((f) => f.code)).toContain("message-params-dropped");
  });

  it("a stored row with hand-written junk props keeps them, and reports instead of dropping", () => {
    const sc = scenarios.find((x) => x.name === "undeclared-prop") as Scenario;
    const r = blueprintToExperience(sc.genesis, { intent: INTENT });
    const a = r.experience?.root.kind === "container" ? r.experience.root.children[0] : undefined;
    expect(a?.kind === "semantic" && a.props).toEqual({ sparkline: true });
  });
});

describe("opToOperations", () => {
  const base = () =>
    stamp(draft(container("root", "U", [widget("m1", "G", { props: { title: "R" } })])));
  const conv = (op: LegacyOperation, st = base()) => opToOperations(op, st);

  it("setProps with a title is setLabel + setProps; a title alone is setLabel alone", () => {
    expect(
      conv({ type: "setProps", nodeId: "m1", patch: { title: "X", unit: "USD" } }).ops
    ).toEqual([
      { type: "setProps", nodeId: "m1", patch: { unit: "USD" } },
      { type: "setLabel", nodeId: "m1", label: { key: "X", fallback: "X" } },
    ]);
    expect(conv({ type: "setProps", nodeId: "m1", patch: { title: "X" } }).ops).toEqual([
      { type: "setLabel", nodeId: "m1", label: { key: "X", fallback: "X" } },
    ]);
  });

  it("renames opaqueHandle to handle and defers the spec to reconciliation", () => {
    const r = conv({ type: "bindProvider", nodeId: "m1", opaqueHandle: "OPQ_z", priority: "P0" });
    expect(r.ops).toEqual([
      { type: "bindProvider", nodeId: "m1", handle: "OPQ_z", priority: "P0" },
    ]);
  });

  it("a prompt that folds to its own base converts to no operation", () => {
    const r = conv({ type: "prompt", text: "x", materialized: [] });
    expect(r.ops).toEqual([]);
    expect(r.findings.map((f) => f.code)).toEqual(["noop-operation"]);
  });

  it("an op that changes nothing but still makes a version converts to an empty prompt", () => {
    const r = conv({ type: "setProps", nodeId: "m1", patch: {} });
    expect(r.ops).toEqual([{ type: "setProps", nodeId: "m1", patch: {} }]);
    // re-sending a spec the handle already has: a new version in the old model, nothing to change in the new
    const spec = builtinSpec("OPQ_a", "sales.summary");
    const declared = stamp({ ...base(), providers: { OPQ_a: spec } });
    const again = conv({ type: "remapProvider", opaqueHandle: "OPQ_a", spec }, declared);
    expect(again.ops).toEqual([{ type: "prompt", text: "no-op remapProvider", materialized: [] }]);
    expect(again.findings.map((f) => f.code)).toEqual(["noop-operation"]);
  });

  it("does not throw on an op that does not apply, or a junk state", () => {
    expect(conv({ type: "removeNode", nodeId: "ghost" }).findings.map((f) => f.code)).toEqual([
      "old-op-failed",
    ]);
    expect(opToOperations({ type: "removeNode", nodeId: "x" }, 5).findings[0]?.code).toBe(
      "malformed-blueprint"
    );
  });

  it("the blueprint artifact it was handed is not mutated", () => {
    const st = base();
    const before = JSON.stringify(legacyBlueprintArtifact(st));
    conv({ type: "setProps", nodeId: "m1", patch: { title: "Z" } }, st);
    expect(JSON.stringify(legacyBlueprintArtifact(st))).toBe(before);
  });
});
