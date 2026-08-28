import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { offlineComposeEffects, offlineTools } from "../../../test/fixtures";
import { buildHarness, fakeMcpInvoke, runFlow } from "../../../test/loomHarness";
import { CorpusLlmProvider } from "../../llm/corpus";
import { registerLlmEffects } from "../../llm/effects";
import { OfflineLlmProvider } from "../../llm/offline";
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

/** Run generation with the corpus serving `name` as the model's plan. */
async function generate(name: string, over: Partial<GenerateInput> = {}) {
  const h = buildHarness({
    flows: [GenerateDashboardFlow],
    registerEffects: (fx) => offlineComposeEffects(fx, CorpusLlmProvider.fromDir(CORPUS)),
  });
  return runFlow<GenerateOutput>(h, GenerateDashboardFlow, {
    ...INPUT,
    prompt: `corpus:${name}`,
    ...over,
  });
}

describe("generate-dashboard — outcome reporting", () => {
  it("reports a clean first-pass generation", async () => {
    const h = buildHarness({
      flows: [GenerateDashboardFlow],
      registerEffects: offlineComposeEffects,
    });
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

    const ids = output.layout?.components.map((c) => c.id).sort();
    expect(ids).toEqual(["by_region", "caveat", "revenue_trend"]);
    const note = output.layout?.components.find((c) => c.id === "caveat");
    expect(note?.config?.text).toMatch(/excludes refunds/);
    // The dropped widget is gone from BOTH artifacts, not just the layout.
    expect(output.manifest?.nodes.map((n) => n.componentId)).not.toContain("headline");
  });

  it("counts the widgets it dropped, not the failures it hit", async () => {
    const { output } = await generate("partial-drop");
    // One widget failed for one reason here, but a single bad widget can trip
    // several gates; the number in the user's summary has to be widgets.
    expect(output.summary).toMatch(/dropped 1 widget/);
  });

  it("reports a failed generation, with the kind that caused it", async () => {
    const h = buildHarness({
      flows: [GenerateDashboardFlow],
      registerEffects: (fx) => {
        registerLlmEffects(fx, new OfflineLlmProvider());
        fakeMcpInvoke({})(fx);
      },
    });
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
