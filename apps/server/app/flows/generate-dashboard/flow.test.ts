import { describe, expect, it } from "vitest";
import { offlineComposeEffects, offlineTools } from "../../../test/fixtures";
import { buildHarness, fakeMcpInvoke, runFlow } from "../../../test/loomHarness";
import { registerLlmEffects } from "../../llm/effects";
import { OfflineLlmProvider } from "../../llm/offline";
import { GenerateDashboardFlow } from "./flow";
import type { GenerateInput, GenerateOutput } from "./flow";

// Integration test for generate-dashboard through loom's real orchestration:
// LLM_GENERATE (offline → the fixed 6-widget plan) → validatePlan (sample each
// tool via faked mcp.invoke → built-in reshape + one real sandbox script → gate).
// No DB, no live model.

const INPUT: GenerateInput = {
  userId: "alice",
  prompt: "sales & inventory overview",
  blueprintId: "bp-test",
  nowIso: "2026-01-15T00:00:00.000Z",
  tools: offlineTools(),
};

describe("generate-dashboard — offline compose + validate", () => {
  it("produces a validated 6-widget dashboard with data for every widget", async () => {
    const h = buildHarness({
      flows: [GenerateDashboardFlow],
      registerEffects: offlineComposeEffects,
    });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT);

    expect(output.ok).toBe(true);
    expect(output.layout?.components).toHaveLength(6);
    // Every widget's data wiring validated (built-ins + the one sandbox script).
    expect(Object.keys(output.data ?? {})).toHaveLength(6);
    const types = output.layout?.components.map((c) => c.type).sort();
    expect(types).toEqual(
      [
        "bar_chart",
        "data_table",
        "data_table",
        "metric_card",
        "status_card",
        "timeseries_chart",
      ].sort()
    );
  });

  it("fails cleanly (ok=false) when the tools its plan needs don't exist", async () => {
    // Offline LLM + faked mcp, but an EMPTY tool list → validatePlan's static gate
    // rejects every dataPlan tool; both attempts fail → a graceful error, no throw.
    const h = buildHarness({
      flows: [GenerateDashboardFlow],
      registerEffects: (fx) => {
        registerLlmEffects(fx, new OfflineLlmProvider());
        fakeMcpInvoke({})(fx);
      },
    });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, {
      ...INPUT,
      tools: [],
    });
    expect(output.ok).toBe(false);
    expect(output.error).toMatch(/couldn't build/i);
  });
});
