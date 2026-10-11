import { describe, expect, it } from "vitest";
import { scenarios } from "../../authoring/fixtures.test-support";
import { hashBlueprint } from "../blueprints";
import { legacyHashOf } from "./authoringPlan";
import { scenarioHistory } from "./legacySeed.test-support";

// The seed addresses every legacy version with a COPY of the old content address (`hashOf` in the
// fixtures). A copy can drift from the real thing and the whole migration corpus would then be
// addressed by an algorithm nobody runs: pin it to the real `hashBlueprint` of the legacy store.
describe("the seed's legacy content address IS the real legacy hashBlueprint", () => {
  it("agrees on every scenario's genesis and every op result, and with the migration's own recompute", async () => {
    const { applyOperation } = await import("@genui/shared");
    let checked = 0;
    for (const s of scenarios) {
      const { genesis, ops } = scenarioHistory(s.name, "bp_prov");
      let cur = genesis;
      const seen = [genesis];
      for (const op of ops) {
        const r = applyOperation(cur, op);
        if (!r.ok) break;
        cur = { ...r.value, versionHash: "" };
        seen.push(cur);
      }
      for (const bp of seen) {
        const real = hashBlueprint({ ...bp, versionHash: "" });
        expect(legacyHashOf({ ...bp, versionHash: "" }), s.name).toBe(real);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it("the seed's stamp (`hashOf`) equals hashBlueprint on the corpus", async () => {
    const { hashOf } = await import("../../authoring/fixtures.test-support");
    for (const s of scenarios) {
      const bp = scenarioHistory(s.name, "bp_prov").genesis;
      expect(hashOf(bp), s.name).toBe(hashBlueprint({ ...bp, versionHash: "" }));
    }
  });
});
