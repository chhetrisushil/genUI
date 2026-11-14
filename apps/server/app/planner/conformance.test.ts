import { type DecideScope, checkPlannerConformance } from "@loomwork/ui-planner";
import { describe, expect, it } from "vitest";
import { offlineTools } from "../../test/fixtures";
import { catalogFor } from "../experience/catalog";
import { OfflineLlmProvider } from "../llm/offline";
import { capabilitiesFromTools } from "./context";
import { countingProvider } from "./testing.test-support";
import {
  offlinePlanner,
  recordingContext,
  scopedPlanner,
  stampingScope,
} from "./testing.test-support";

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
      ctx: {
        decide: async <T>(_id: string, decider: (s: DecideScope) => T | Promise<T>) =>
          decider({ invokeTransient: () => Promise.reject(new Error("no scope")) }),
      },
      modelCalls: () => provider.calls,
    });
    expect(findings.map((f) => f.code)).toContain("replay-recalled-model");
  });

  it("decides through the scope as the deciding execution (scopeProbe), and a replay makes no scope call", async () => {
    // Production's wiring (planner/instance.ts): model + invoker built PER DECIDER from the scope.
    // Without a scopeProbe the kit does not check the scope contract at all, so this is the run
    // that proves the planner's calls really go through it.
    const provider = countingProvider(new OfflineLlmProvider());
    const { planner, fx } = scopedPlanner(provider);
    const scope = stampingScope(fx, "exec-1");
    const findings = await checkPlannerConformance(planner, {
      intent: { objective: "sales & inventory overview", source: "user" },
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" },
      revision: { text: "filter everything to EMEA" },
      ctx: recordingContext(scope),
      modelCalls: () => provider.calls,
      scopeProbe: { identity: "exec-1", calls: () => scope.calls },
    });
    expect(findings).toEqual([]);
    // Not vacuous: the model call AND the tool samples / sandbox proofs all went through the scope.
    const tools = new Set(scope.calls.map((c) => c.toolId));
    expect(tools).toContain("llm.generate");
    expect(tools).toContain("mcp.invoke");
    expect(tools).toContain("sandbox.eval");
  });

  it("the probe is live: a planner that bypasses the scope is reported scope-unused", async () => {
    const { planner, provider, fx } = offlinePlanner(); // plain invoker: never touches the scope
    const scope = stampingScope(fx, "exec-1");
    const findings = await checkPlannerConformance(planner, {
      intent: { objective: "sales & inventory overview", source: "user" },
      catalog: catalogFor("alice"),
      capabilities: capabilitiesFromTools(offlineTools()),
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "genui.dashboard" },
      revision: { text: "filter everything to EMEA" },
      ctx: recordingContext(scope),
      modelCalls: () => provider.calls,
      scopeProbe: { identity: "exec-1", calls: () => scope.calls },
    });
    expect(findings.map((f) => f.code)).toContain("scope-unused");
  });
});
