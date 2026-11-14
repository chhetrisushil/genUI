import { InMemoryContentStore } from "@loomwork/plugin-content";
import { walk } from "@loomwork/ui-core";
import { EXPERIENCE_COMPOSED, putExperience } from "@loomwork/ui-core/log";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offlineTools } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { OfflineLlmProvider } from "../../llm/offline";
import { setPlannerForTests } from "../../planner/instance";
import { countToolInvocations, offlinePlanner } from "../../planner/testing.test-support";
import { GenerateDashboardFlow } from "./flow";
import type { GenerateInput, GenerateOutput } from "./flow";

// generate-dashboard through loom's real orchestration, over GenuiPlanner: the offline model
// returns the fixed 6-widget plan, the planner validates it against faked tools (built-in
// reshape + one real sandbox script) and the flow folds the decided ops into a sealed
// Experience. No DB, no live model.

const INPUT: GenerateInput = {
  userId: "alice",
  prompt: "sales & inventory overview",
  blueprintId: "bp-test",
  nowIso: "2026-01-15T00:00:00.000Z",
  tools: offlineTools(),
};

afterEach(() => setPlannerForTests(undefined));

describe("generate-dashboard — compose through GenuiPlanner", () => {
  it("produces a sealed Experience with six providers, one per data widget", async () => {
    setPlannerForTests(offlinePlanner().planner);
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT);

    expect(output.ok).toBe(true);
    const exp = output.experience;
    expect(exp?.versionHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.keys(exp?.providers ?? {})).toHaveLength(6);
    expect(Object.keys(output.data ?? {})).toHaveLength(6);
    const types: string[] = [];
    if (exp) walk(exp.root, (n) => n.kind === "semantic" && types.push(n.type));
    expect(types.sort()).toEqual(
      [
        "bar_chart",
        "data_table",
        "data_table",
        "metric_card",
        "status_card",
        "timeseries_chart",
      ].sort()
    );
    expect(exp?.intent).toEqual({ objective: INPUT.prompt, source: "user" });
    expect(output.report?.modelId).toBe("offline");
  });

  it("records EXPERIENCE_COMPOSED whose ref is the address the version store writes", async () => {
    setPlannerForTests(offlinePlanner().planner);
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const { output } = await runFlow<GenerateOutput>(
      h,
      GenerateDashboardFlow,
      INPUT,
      "wf-composed"
    );
    expect(output.experience).toBeDefined();

    const events = await h.eventStore.read("wf-composed");
    const composed = events.filter((e) => e.eventType === EXPERIENCE_COMPOSED);
    expect(composed).toHaveLength(1);
    // ONE decision for the whole plan; nothing else was journaled around it.
    expect(events.filter((e) => e.eventType === "DECISION_RECORDED")).toHaveLength(1);
    expect(events.some((e) => e.eventType === "STEP_COMPLETED")).toBe(false);
    const payload = (composed[0] as unknown as { payload: Record<string, unknown> }).payload;
    // The ref is the address `putExperience` (what `putVersion` calls) returns for the same bytes.
    const stored = await putExperience(new InMemoryContentStore(), output.experience as never);
    expect(stored.ok).toBe(true);
    expect((payload.ref as { __loomContent: string }).__loomContent).toBe(
      stored.ok ? stored.ref.__loomContent : undefined
    );
    expect(payload.parents).toEqual(output.experience?.parents);
    expect((payload.ops as unknown[]).length).toBeGreaterThan(0);
  });

  it("a replayed generation calls no model and no tool", async () => {
    const { planner, provider, fx } = offlinePlanner();
    const composed = vi.spyOn(planner, "composeDashboard");
    const used = countToolInvocations(fx);
    setPlannerForTests(planner);
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const first = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT, "wf-replay");
    expect(first.output.ok).toBe(true);
    const callsAfterFirst = provider.calls;
    expect(callsAfterFirst).toBeGreaterThan(0);
    // The control: the first run DID sample tools and prove scripts, so zero growth below means something.
    expect(used.tool).toBeGreaterThan(0);
    expect(used.sandbox).toBeGreaterThan(0);
    expect(composed).toHaveBeenCalledTimes(1);
    const toolsAfterFirst = { ...used };

    // The same execution re-driven from its log (what a crash recovery does): the decision is
    // served from DECISION_RECORDED, so the planner's model calls and tool samples never run.
    const again = await (
      await h.runtime.resumeAs(
        "wf-replay",
        "generate-dashboard",
        { eventType: "Replay", payload: null },
        { strategy: "operator-ack" }
      )
    ).waitForCompletion();
    expect(again.status).toBe("completed");
    expect((again.variables._output as GenerateOutput).experience).toEqual(first.output.experience);
    expect(provider.calls).toBe(callsAfterFirst);
    // The runner DID re-run (the planner was called again), yet nothing beneath it executed:
    // no tool sample, no sandbox proof.
    expect(composed).toHaveBeenCalledTimes(2);
    expect(used).toEqual(toolsAfterFirst);

    // Negative: a NEW execution has no recorded decision, so it does call the model.
    await runFlow<GenerateOutput>(h, GenerateDashboardFlow, INPUT, "wf-replay-2");
    expect(provider.calls).toBeGreaterThan(callsAfterFirst);
  });

  it("fails cleanly (ok=false) when the tools its plan needs don't exist", async () => {
    setPlannerForTests(offlinePlanner(new OfflineLlmProvider()).planner);
    const h = buildHarness({ flows: [GenerateDashboardFlow] });
    const { output } = await runFlow<GenerateOutput>(h, GenerateDashboardFlow, {
      ...INPUT,
      tools: [],
    });
    expect(output.ok).toBe(false);
    expect(output.error).toBeTruthy();
    expect(output.experience).toBeUndefined();
    expect(output.outcome?.result).toBe("failed");
  });
});
