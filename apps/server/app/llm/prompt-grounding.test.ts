import { type LlmProvider, type LlmRequest, type LlmResponse, textOf } from "@loom/llm";
import { afterEach, describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW, offlineTools } from "../../test/fixtures";
import { buildHarness, fakeMcpInvoke, runFlow } from "../../test/loomHarness";
import { artifactsToExperience } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { GenerateDashboardFlow } from "../flows/generate-dashboard/flow";
import type { GenerateInput } from "../flows/generate-dashboard/flow";
import { RefineDashboardFlow } from "../flows/refine-dashboard/flow";
import type { RefineExperienceInput } from "../flows/refine-dashboard/flow";
import { setPlannerForTests } from "../planner/instance";
import { plannerOver } from "../planner/testing.test-support";
import { registerLlmEffects } from "./effects";
import { OfflineLlmProvider } from "./offline";

// Per-application brand-guide grounding: the free-text guide must reach the ACTUAL
// model request for generate AND refine. Offline mode ignores guide content (it
// routes on the system prompt), so we wrap the offline provider in a recorder and
// assert the guide landed in the user message — the real end-to-end wiring, minus
// a live model. The system-prompt marker phrases stay intact, so offline still
// answers and the flow runs to completion.

class RecordingProvider implements LlmProvider {
  readonly requests: LlmRequest[] = [];
  private readonly inner = new OfflineLlmProvider();
  async complete(request: LlmRequest): Promise<LlmResponse> {
    this.requests.push(request);
    return this.inner.complete(request);
  }
}

const GUIDE = "Voice: terse and numeric. Always lead with the single headline number.";

function userContent(req: LlmRequest): string {
  const msg = req.messages.find((m) => m.role === "user");
  return msg === undefined ? "" : textOf(msg.content);
}

const GEN_INPUT: GenerateInput = {
  userId: "alice",
  prompt: "sales & inventory overview",
  blueprintId: "bp-test",
  nowIso: "2026-01-15T00:00:00.000Z",
  tools: offlineTools(),
};

/** The head the refine runs over: the offline plan's Experience (what a stored checkpoint is). */
async function refineInput(): Promise<RefineExperienceInput> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("offline-plan fixture missing");
  const r = artifactsToExperience({
    dashboardId: "bp-test",
    ownerId: "alice",
    layout: fx.layout,
    manifest: fx.manifest,
    intent: { objective: "sales & inventory overview", source: "user" },
    meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
  });
  if (r.experience === undefined) throw new Error("fixture did not convert");
  return {
    userId: "alice",
    blueprintId: "bp-test",
    instruction: "add a revenue trend",
    experience: r.experience,
    fields: r.fields,
    scripts: Object.fromEntries(r.scripts),
    nowIso: "2026-01-15T00:00:00.000Z",
    tools: offlineTools(),
  };
}

afterEach(() => setPlannerForTests(undefined));

function recordingHarness(flow: typeof GenerateDashboardFlow) {
  const provider = new RecordingProvider();
  // Generate and refine run over GenuiPlanner (their model calls are transient, inside the
  // decision), so the recorder goes under the planner.
  setPlannerForTests(plannerOver(provider));
  const h = buildHarness({
    flows: [flow],
    registerEffects: (fx) => {
      registerLlmEffects(fx, provider);
      fakeMcpInvoke(DOMAIN_TOOL_RAW)(fx);
    },
  });
  return { h, provider };
}

describe("brand-guide prompt grounding", () => {
  it("threads an application's brand guide into the GENERATE request", async () => {
    const { h, provider } = recordingHarness(GenerateDashboardFlow);
    await runFlow(h, GenerateDashboardFlow, { ...GEN_INPUT, brandGuide: GUIDE });

    const content = userContent(provider.requests[0]);
    expect(content).toContain("BRAND STYLE GUIDE");
    expect(content).toContain(GUIDE);
  });

  it("threads an application's brand guide into the REFINE request", async () => {
    const { h, provider } = recordingHarness(RefineDashboardFlow);
    await runFlow(h, RefineDashboardFlow, { ...(await refineInput()), brandGuide: GUIDE });

    const content = userContent(provider.requests[0]);
    expect(content).toContain("BRAND STYLE GUIDE");
    expect(content).toContain(GUIDE);
  });

  it("omits the brand block entirely when the application has no guide", async () => {
    const { h, provider } = recordingHarness(GenerateDashboardFlow);
    await runFlow(h, GenerateDashboardFlow, GEN_INPUT); // no brandGuide

    expect(userContent(provider.requests[0])).not.toContain("BRAND STYLE GUIDE");
  });
});
