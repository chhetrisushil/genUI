import { checkPlannerConformance } from "@loom-ui/planner";
import { describe, expect, it } from "vitest";
import { offlineTools } from "../../test/fixtures";
import { catalogFor } from "../experience/catalog";
import { capabilitiesFromTools } from "./context";
import { offlinePlanner, recordingContext } from "./testing.test-support";

describe("GenuiPlanner passes loom-ui's planner conformance kit", () => {
  it("compose → ops that validate; replay serves the decision; revise is one prompt op; usage replays", async () => {
    const { planner, provider } = offlinePlanner();
    const ctx = recordingContext();
    const intent = { objective: "sales & inventory overview", source: "user" } as const;
    const catalog = catalogFor("alice");
    const capabilities = capabilitiesFromTools(offlineTools());
    const findings = await checkPlannerConformance(planner, {
      intent,
      catalog,
      capabilities,
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" },
      revision: { text: "filter everything to EMEA" },
      ctx,
      modelCalls: () => provider.calls,
    });
    expect(findings).toEqual([]);
    // The kit's replay checks are only meaningful if the model was really called and usage was
    // really reported: "none" on both calls would compare equal and prove nothing.
    expect(provider.calls).toBeGreaterThan(0);
    const calls = provider.calls;
    const served = await planner.compose({ intent, catalog, capabilities, surface: "web" }, ctx);
    expect(provider.calls).toBe(calls);
    expect(served.report.usage?.inputTokens).toBeGreaterThan(0);
    expect(served.report.usage?.outputTokens).toBeGreaterThan(0);
  });

  it("the kit is live here: a context that never records is caught re-calling the model", async () => {
    const { planner, provider } = offlinePlanner();
    const findings = await checkPlannerConformance(planner, {
      intent: { objective: "sales & inventory overview", source: "user" },
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" },
      revision: { text: "filter everything to EMEA" },
      ctx: { decide: async <T>(_id: string, decider: () => T | Promise<T>) => decider() },
      modelCalls: () => provider.calls,
    });
    expect(findings.map((f) => f.code)).toContain("replay-recalled-model");
  });
});
