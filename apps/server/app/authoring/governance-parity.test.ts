import {
  type Blueprint,
  type RegistrySnapshot,
  checkBindingCompleteness,
  checkCostLatency,
  checkExperienceBindingCompleteness,
  checkExperienceCostLatency,
  checkExperienceLocalization,
  checkExperiencePinFreshness,
  checkExperienceRbacFeasibility,
  checkExperienceSchemaDag,
  checkExperienceSensitiveExposure,
  checkLocalization,
  checkPinFreshness,
  checkRbacFeasibility,
  checkSchemaDag,
  checkSensitiveExposure,
} from "@genui/shared";
import { describe, expect, it } from "vitest";
import { historyOf, scenarios } from "./fixtures.test-support";
import { blockingFindings, blueprintToExperience } from "./forward";
import { synthesizeIntent } from "./intent";

// A4a parity: the Experience-typed presubmit checks (packages/shared) and the Blueprint-typed ones
// they replace must say the SAME THING about the same stored version, over the whole golden corpus
// (every stored-row shape of the old authoring tables). Where the logic is unchanged the report
// text is byte-identical (the migration carries old `checks` verbatim, new reports use new text:
// they must not differ for no reason). Where the model changed what is decidable (schema-dag detail),
// the STATUS is the contract.

const registries = (bp: Blueprint): Record<string, RegistrySnapshot> => {
  const tools = Object.values(bp.providers).flatMap((p) =>
    p.executionGraph.map((s) => ({ name: s.toolName, schemaHash: s.toolSchemaHash }))
  );
  return {
    matching: { tools },
    drifted: { tools: tools.map((t) => ({ ...t, schemaHash: `${t.schemaHash}-new` })) },
    missing: { tools: [] },
    hidden: { tools, leastPrivilegeToolNames: [] },
  };
};

let compared = 0;

describe("old and new presubmit checks agree over the golden corpus", () => {
  for (const s of scenarios) {
    it(s.name, () => {
      const { versions } = historyOf(s);
      for (const bp of versions) {
        const f = blueprintToExperience(bp, { intent: synthesizeIntent("Fixture") });
        if (f.experience === undefined || blockingFindings(f.findings).length > 0) continue;
        const exp = f.experience;
        compared++;

        expect(checkExperienceBindingCompleteness(exp)).toEqual(checkBindingCompleteness(bp));
        expect(checkExperienceCostLatency(exp)).toEqual(checkCostLatency(bp));
        expect(checkExperienceSchemaDag(exp).status).toBe(checkSchemaDag(bp).status);
        expect(checkExperienceLocalization(exp)).toEqual(checkLocalization(bp));
        for (const [name, reg] of Object.entries(registries(bp))) {
          expect(checkExperiencePinFreshness(exp, reg), name).toEqual(checkPinFreshness(bp, reg));
          expect(checkExperienceRbacFeasibility(exp, reg), name).toEqual(
            checkRbacFeasibility(bp, reg)
          );
        }
        // The sensitive scan reads the title from `label` now, as it read `props.title`; the same
        // words are flagged in the same places.
        expect(checkExperienceSensitiveExposure(exp)).toEqual(checkSensitiveExposure(bp));
      }
    });
  }

  it("compared a meaningful number of versions (the loop is not vacuous)", () => {
    expect(compared).toBeGreaterThan(20);
  });
});
