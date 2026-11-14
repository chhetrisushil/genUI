import * as path from "node:path";
import { type Experience, walk } from "@loomwork/ui-core";
import { afterEach, describe, expect, it } from "vitest";
import { offlineTools } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { CorpusLlmProvider } from "../../llm/corpus";
import { OfflineLlmProvider } from "../../llm/offline";
import { setPlannerForTests } from "../../planner/instance";
import { plannerOver } from "../../planner/testing.test-support";
import { GenerateDashboardFlow } from "./flow";
import type { GenerateInput, GenerateOutput } from "./flow";

// The generate flow must report HOW it ended, not just whether it worked — see
// compose/outcome.ts. Driven through loom's real orchestration so the trace is
// assembled the way it is in production, and off the golden corpus so each case
// is a recorded plan rather than one invented for the assertion.

const CORPUS = path.resolve(__dirname, "../../../test/corpus/plans");

const INPUT: GenerateInput = {
  userId: "alice",
  prompt: "sales & inventory overview",
  blueprintId: "bp-outcome",
  nowIso: "2026-01-15T00:00:00.000Z",
  tools: offlineTools(),
};

afterEach(() => setPlannerForTests(undefined));

/** The semantic nodes of an Experience, by id. */
function semantic(exp: Experience | undefined) {
  const out: { id: string; props: Record<string, unknown> }[] = [];
  if (exp)
    walk(exp.root, (n) => {
      if (n.kind === "semantic") out.push({ id: n.id, props: n.props as Record<string, unknown> });
    });
  return out;
}

/** Run generation with the corpus serving `name` as the model's plan. */
async function generate(name: string, over: Partial<GenerateInput> = {}) {
  setPlannerForTests(plannerOver(CorpusLlmProvider.fromDir(CORPUS)));
  const h = buildHarness({ flows: [GenerateDashboardFlow] });
  return runFlow<GenerateOutput>(h, GenerateDashboardFlow, {
    ...INPUT,
    prompt: `corpus:${name}`,
    ...over,
  });
}

describe("generate-dashboard — outcome reporting", () => {
  it("reports a clean first-pass generation", async () => {
    setPlannerForTests(plannerOver(new OfflineLlmProvider()));
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT);

    expect(output.ok).toBe(true);
    expect(output.outcome).toMatchObject({
      result: "clean",
      attempts: 1,
      widgetsPlanned: 6,
      widgetsKept: 6,
      failureKinds: [],
    });
  });

  // The case this whole module exists for. Before it, the only trace of a
  // degraded dashboard was a parenthetical in prose that nothing counted.
  it("reports a partial result and what it cost", async () => {
    const { output } = await generate("partial-drop");

    expect(output.ok).toBe(true);
    expect(output.outcome?.result).toBe("partial");
    expect(output.outcome?.attempts).toBe(2);
    expect(output.outcome?.failureKinds).toEqual(["wrongShapeForWidget"]);
    expect(output.outcome?.widgetsPlanned).toBe(4);
    expect(output.outcome?.widgetsKept).toBe(3);
  });

  // A note carries its content inline and never hydrates, so nothing about it
  // CAN fail validation. Requiring a validated handle deleted the model's own
  // commentary whenever an unrelated widget's wiring was wrong.
  it("keeps the static widgets when it drops a broken one", async () => {
    const { output } = await generate("partial-drop");

    const nodes = semantic(output.experience);
    expect(nodes.map((n) => n.id).sort()).toEqual(["by_region", "caveat", "revenue_trend"]);
    expect(JSON.stringify(nodes.find((n) => n.id === "caveat")?.props)).toMatch(/excludes refunds/);
    // The dropped widget is gone from the providers too, not just the tree: the two data
    // widgets that survived are the only ones bound.
    expect(Object.keys(output.experience?.providers ?? {})).toHaveLength(2);
  });

  it("counts the widgets it dropped, not the failures it hit", async () => {
    const { output } = await generate("partial-drop");
    // One widget failed for one reason here, but a single bad widget can trip
    // several gates; the number in the user's summary has to be widgets.
    expect(output.summary).toMatch(/dropped 1 widget/);
  });

  it("reports a failed generation, with the kind that caused it", async () => {
    setPlannerForTests(plannerOver(new OfflineLlmProvider()));
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    // No tools at all → the static gate rejects every dataPlan on both passes.
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, {
      ...INPUT,
      tools: [],
    });

    expect(output.ok).toBe(false);
    expect(output.outcome).toMatchObject({
      result: "failed",
      attempts: 2,
      widgetsKept: 0,
      failureKinds: ["unknownTool"],
    });
    // The failure path must still carry an outcome — a baseline that only counts
    // successes has a structurally zero failure rate.
    expect(output.outcome).toBeDefined();
  });

  it("attributes a hallucinated tool rather than lumping it in as a failure", async () => {
    const { output } = await generate("unknown-tool");
    // Every id resolves and two tools are real, but the static gate rejects the
    // whole plan with no data — so this is a hard failure, not a partial.
    expect(output.outcome?.result).toBe("failed");
    expect(output.outcome?.failureKinds).toEqual(["unknownTool"]);
  });
});
