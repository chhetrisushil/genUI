import type { LlmProvider, LlmRequest, LlmResponse } from "@loomwork/llm";
import { afterEach, describe, expect, it } from "vitest";
import { offlineTools } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { OfflineLlmProvider } from "../../llm/offline";
import { setPlannerForTests } from "../../planner/instance";
import { plannerOver } from "../../planner/testing.test-support";
import { GenerateDashboardFlow } from "./flow";
import type { GenerateInput, GenerateOutput } from "./flow";

// The generate flow must sum LLM token usage (across every model call, incl.
// retries) into output.tokens — the seam the service persists as the dashboard's
// cumulative total. Offline generation makes exactly ONE successful model call, so
// a provider that reports fixed usage lets us assert the count exactly.

class UsageProvider implements LlmProvider {
  private readonly inner = new OfflineLlmProvider();
  constructor(private readonly usage: { inputTokens: number; outputTokens: number }) {}
  async complete(req: LlmRequest): Promise<LlmResponse> {
    return { ...(await this.inner.complete(req)), usage: this.usage };
  }
}

const INPUT: GenerateInput = {
  userId: "alice",
  prompt: "sales & inventory overview",
  blueprintId: "bp-tok",
  nowIso: "2026-01-15T00:00:00.000Z",
  tools: offlineTools(),
};

afterEach(() => setPlannerForTests(undefined));

describe("generate-dashboard — token accounting", () => {
  it("sums the model call's usage into output.tokens", async () => {
    setPlannerForTests(plannerOver(new UsageProvider({ inputTokens: 800, outputTokens: 400 })));
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT);

    expect(output.ok).toBe(true);
    // Exactly one successful generate call → its usage is the whole total.
    expect(output.tokens).toEqual({ input: 800, output: 400 });
  });

  it("reports zero tokens when the provider gives no usage (offline)", async () => {
    setPlannerForTests(plannerOver(new OfflineLlmProvider())); // no usage on the response
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT);

    expect(output.ok).toBe(true);
    expect(output.tokens).toEqual({ input: 0, output: 0 });
  });
});
