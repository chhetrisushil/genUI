import {
  type Blueprint,
  type RegistrySnapshot,
  checkBindingCompleteness,
  checkCostLatency,
  checkLocalization,
  checkPinFreshness,
  checkRbacFeasibility,
  checkSchemaDag,
  checkSensitiveExposure,
} from "@genui/shared";
import {
  checkExperienceBindingCompleteness,
  checkExperienceCostLatency,
  checkExperienceLocalization,
  checkExperiencePinFreshness,
  checkExperienceRbacFeasibility,
  checkExperienceSchemaDag,
  checkExperienceSensitiveExposure,
} from "@genui/shared/experience-governance";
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

// Versions compared / versions skipped because the conversion reported a BLOCKING finding (the
// forward pass refuses them, so there is no Experience to check). The nine scenarios below are the
// ones whose every version is such a case: they exist to prove the conversion refuses. If a
// scenario is added or a refusal changes, these numbers move on purpose.
const EXPECTED_COMPARED = 47;
const EXPECTED_SKIPPED = 12;
const EXPECTED_ALL_SKIPPED = [
  "tied-order-keys-reorders",
  "non-base-62-order-key-remapped",
  "non-base-62-order-key-unmapped",
  "message-with-params",
  "unknown-component-type",
  "unknown-type-version",
  "undeclared-prop",
  "empty-title",
  "ambiguous-builtin-reshaper-type",
];

/**
 * The failing finding CLASSES in a schema-dag detail. The old and new gates word the same defect
 * differently (the new one names loom-ui's finding: "depends on X, which is not a step of this
 * graph ...", "the execution graph has a dependency cycle ..."), so the contract is the SET of
 * classes, not the sentence. The all-pass sentence is identical and covered by the status compare.
 */
const CLASSES: Array<[string, RegExp]> = [
  ["handle-mismatch", /handle mismatch|stored under ".*" but declares handle/],
  ["dependency-unknown", /depends on/],
  ["cycle", /cycle/],
  ["step-duplicate", /appears more than once/],
  ["dangling-binding", /bound to unknown handle/],
];
const classesOf = (r: { status: string; detail: string }): string[] =>
  r.status === "pass"
    ? []
    : [
        ...new Set(
          r.detail
            .split("; ")
            .flatMap((part) => CLASSES.filter(([, re]) => re.test(part)).map(([c]) => c))
        ),
      ].sort();

const sameSchemaDag = (
  bp: Blueprint,
  exp: Parameters<typeof checkExperienceSchemaDag>[0]
): string[] => {
  const o = checkSchemaDag(bp);
  const n = checkExperienceSchemaDag(exp);
  expect(n.status).toBe(o.status);
  expect(classesOf(n)).toEqual(classesOf(o));
  return classesOf(o);
};

const contributed = new Map<string, number>();
let compared = 0;
let skippedBlocking = 0;

describe("old and new presubmit checks agree over the golden corpus", () => {
  for (const s of scenarios) {
    it(s.name, () => {
      const { versions } = historyOf(s);
      let mine = 0;
      for (const bp of versions) {
        const f = blueprintToExperience(bp, { intent: synthesizeIntent("Fixture") });
        if (f.experience === undefined || blockingFindings(f.findings).length > 0) {
          skippedBlocking++;
          continue;
        }
        const exp = f.experience;
        compared++;
        mine++;

        expect(checkExperienceBindingCompleteness(exp)).toEqual(checkBindingCompleteness(bp));
        expect(checkExperienceCostLatency(exp)).toEqual(checkCostLatency(bp));
        sameSchemaDag(bp, exp);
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
      contributed.set(s.name, mine);
    });
  }

  it("every scenario contributed, and the compared count is exact (the loop is not vacuous)", () => {
    expect([...contributed.keys()].sort()).toEqual(scenarios.map((s) => s.name).sort());
    const empty = [...contributed].filter(([, n]) => n === 0).map(([name]) => name);
    expect(empty, "scenarios whose every version was skipped").toEqual(EXPECTED_ALL_SKIPPED);
    expect(compared).toBe(EXPECTED_COMPARED);
    expect(skippedBlocking).toBe(EXPECTED_SKIPPED);
  });
});

describe("schema-dag: the failing finding classes agree on defective graphs", () => {
  // The corpus passes this check everywhere, so a status/class compare over it alone proves only
  // that both say "pass". Break a clean version four ways and compare the classes the two gates name.
  const clean = (): Blueprint => {
    for (const s of scenarios) {
      for (const bp of historyOf(s).versions) {
        const f = blueprintToExperience(bp, { intent: synthesizeIntent("Fixture") });
        if (
          f.experience !== undefined &&
          blockingFindings(f.findings).length === 0 &&
          Object.values(bp.providers).some((p) => p.executionGraph.length > 0) &&
          JSON.stringify(bp.layout).includes('"binding"')
        )
          return bp;
      }
    }
    throw new Error("no clean version with a provider step in the corpus");
  };
  const firstHandle = (bp: Blueprint): string =>
    Object.keys(bp.providers).find(
      (h) => (bp.providers[h]?.executionGraph.length ?? 0) > 0
    ) as string;
  const mutate = (fn: (bp: Blueprint, handle: string) => void): Blueprint => {
    const bp = structuredClone(clean());
    fn(bp, firstHandle(bp));
    return bp;
  };
  const run = (bp: Blueprint): string[] => {
    const f = blueprintToExperience(bp, { intent: synthesizeIntent("Fixture") });
    expect(f.experience, "the defective version must still convert").toBeDefined();
    return sameSchemaDag(bp, f.experience as NonNullable<typeof f.experience>);
  };

  it("an unknown dependency", () => {
    const bp = mutate((b, h) => {
      (b.providers[h]?.executionGraph[0] as { dependsOn: string[] }).dependsOn = ["ghost"];
    });
    expect(run(bp)).toEqual(["dependency-unknown"]);
  });
  it("a cycle", () => {
    const bp = mutate((b, h) => {
      const g = b.providers[h]?.executionGraph as Array<{ stepId: string; dependsOn: string[] }>;
      const [first] = g;
      if (first === undefined) return;
      first.dependsOn = [first.stepId];
    });
    expect(run(bp)).toEqual(["cycle"]);
  });
  // A handle mismatch (`opaqueHandle` != its key) is deliberately NOT compared: the forward
  // conversion derives the Experience's handle from the key, so the defect does not survive into
  // the Experience and the new gate has nothing to report (the old gate's finding is about a stored
  // field the new model does not have).
  it("a binding to a handle no provider has", () => {
    const bp = mutate((b) => {
      const walkNodes = (n: unknown): void => {
        if (n === null || typeof n !== "object") return;
        const o = n as { binding?: { opaqueHandle: string }; children?: unknown[] };
        if (o.binding !== undefined) o.binding.opaqueHandle = "ghost_handle";
        o.children?.forEach(walkNodes);
      };
      walkNodes(b.layout);
    });
    expect(run(bp)).toEqual(["dangling-binding"]);
  });
});
