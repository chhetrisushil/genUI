import { describe, expect, it } from "vitest";
import { offlineComposeEffects, offlineTools } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { RefineDashboardFlow } from "./flow";
import type { RefineFlowInput, RefineFlowOutput } from "./flow";

// Integration test for refine-dashboard: current plan + instruction → LLM_REFINE
// (offline: a region instruction re-scopes regional widgets' params) → validatePlan.
// The offline provider parses the plan out of the prompt, so this exercises the
// real refine round-trip end-to-end (no DB, no live model).

const currentPlan = {
  title: "Sales overview",
  summary: "Sales & inventory",
  components: [
    {
      id: "revenue_summary",
      type: "metric_card",
      title: "Revenue (30d)",
      role: "what",
      position: { x: 0, y: 0, w: 4, h: 2 },
      priority: "P1",
      config: {},
      dataPlan: { tool: "sales.summary", params: { from: "$now-30d", to: "$now" }, dependsOn: [] },
    },
    {
      id: "by_region",
      type: "bar_chart",
      title: "Revenue by region",
      role: "why",
      position: { x: 0, y: 2, w: 6, h: 4 },
      priority: "P1",
      config: {},
      dataPlan: {
        tool: "sales.revenue_by_region",
        params: { from: "$now-30d", to: "$now" },
        dependsOn: [],
      },
    },
  ],
};

const INPUT: RefineFlowInput = {
  userId: "alice",
  blueprintId: "bp-test",
  title: "Sales overview",
  instruction: "focus on the EMEA region",
  currentPlanJson: JSON.stringify(currentPlan),
  nowIso: "2026-01-15T00:00:00.000Z",
  tools: offlineTools(),
};

describe("refine-dashboard — offline re-scope + validate", () => {
  it("re-scopes a regional widget to EMEA and re-validates", async () => {
    const h = buildHarness({
      flows: [RefineDashboardFlow],
      registerEffects: offlineComposeEffects,
    });
    const { output } = await runFlow<RefineFlowOutput>(h, RefineDashboardFlow, INPUT);

    expect(output.ok).toBe(true);
    expect(output.summary).toMatch(/EMEA/);
    // The regional widget (sales.summary) picked up region:"EMEA" in its manifest node.
    const node = output.manifest?.nodes.find((n) => n.tool === "sales.summary");
    expect(node?.params).toMatchObject({ region: "EMEA" });
    // Both widgets still validated to canonical data.
    expect(Object.keys(output.data ?? {})).toHaveLength(2);
  });
});
