import type { Experience } from "@loom-ui/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offlineComposeEffects, offlineTools } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { artifactsToExperience, blockingFindings } from "../../experience/convert";
import { legacyFixtures } from "../../experience/fixtures.test-support";
import { setPlannerForTests } from "../../planner/instance";
import { countToolInvocations, offlinePlanner } from "../../planner/testing.test-support";
import { RefineDashboardFlow } from "./flow";
import type { RefineExperienceInput, RefineFlowInput, RefineFlowOutput } from "./flow";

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

// ── The Experience form: the head refines through GenuiPlanner.reviseDashboard ───────────────

afterEach(() => setPlannerForTests(undefined));

async function head(): Promise<RefineExperienceInput> {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  const r = artifactsToExperience({
    dashboardId: "bp-test",
    ownerId: "alice",
    layout: fx.layout,
    manifest: fx.manifest,
    intent: { objective: "sales & inventory overview", source: "user" },
    meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
  });
  if (r.experience === undefined || blockingFindings(r.findings).length > 0)
    throw new Error("fixture did not convert");
  return {
    userId: "alice",
    blueprintId: "bp-test",
    instruction: "focus on the EMEA region",
    experience: r.experience,
    fields: r.fields,
    scripts: Object.fromEntries(r.scripts),
    nowIso: "2026-01-15T00:00:00.000Z",
    tools: offlineTools(),
  };
}

/** Every provider whose last (terminal) step carries `region: "EMEA"`. */
const emea = (exp: Experience): number =>
  Object.values(exp.providers).filter(
    (p) =>
      (p.executionGraph.at(-1)?.arguments as { region?: string } | undefined)?.region === "EMEA"
  ).length;

describe("refine-dashboard — over the head's Experience", () => {
  it("revises the head with one prompt op: a new head scoped to EMEA", async () => {
    const input = await head();
    expect(emea(input.experience)).toBe(0);
    const { planner } = offlinePlanner();
    setPlannerForTests(planner);
    const h = buildHarness({ flows: [RefineDashboardFlow] });
    const { output } = await runFlow<RefineFlowOutput>(h, RefineDashboardFlow, input, "wf-refine");

    expect(output.ok).toBe(true);
    expect(output.summary).toMatch(/EMEA/);
    const next = output.experience!;
    expect(next.versionHash).not.toBe(input.experience.versionHash);
    // The revised head is the NEXT version of the old one (lineage).
    expect(next.parents).toEqual([input.experience.versionHash]);
    expect(emea(next)).toBe(5);
    expect(Object.keys(next.providers)).toHaveLength(
      Object.keys(input.experience.providers).length
    );
    // Exactly one decision for the revision, and the recorded composition names the new head.
    const events = await h.eventStore.read("wf-refine");
    expect(events.filter((e) => e.eventType === "DECISION_RECORDED")).toHaveLength(1);
    const composed = events.filter((e) => e.eventType === "EXPERIENCE_COMPOSED");
    expect(composed).toHaveLength(1);
    const payload = composed[0]!.payload as { ops: { op: { type: string } }[]; parents: string[] };
    expect(payload.ops.map((o) => o.op.type)).toEqual(["prompt"]);
    expect(payload.parents).toEqual([input.experience.versionHash]);
  });

  it("scopes the revision to the clicked widget", async () => {
    const input = { ...(await head()), scopeNodeIds: ["by_region"] };
    setPlannerForTests(offlinePlanner().planner);
    const h = buildHarness({ flows: [RefineDashboardFlow] });
    const { output } = await runFlow<RefineFlowOutput>(h, RefineDashboardFlow, input);
    expect(output.ok).toBe(true);
  });

  it("a replayed refine calls no model and no tool", async () => {
    const input = await head();
    const { planner, provider, fx } = offlinePlanner();
    const revised = vi.spyOn(planner, "reviseDashboard");
    const used = countToolInvocations(fx);
    setPlannerForTests(planner);
    const h = buildHarness({ flows: [RefineDashboardFlow] });
    await runFlow<RefineFlowOutput>(h, RefineDashboardFlow, input, "wf-refine-replay");
    const calls = provider.calls;
    expect(calls).toBeGreaterThan(0);
    // The control: the first run did reach the tool/sandbox seam (otherwise zero growth is vacuous).
    expect(used.tool + used.sandbox).toBeGreaterThan(0);
    expect(revised).toHaveBeenCalledTimes(1);
    const before = { ...used };
    const again = await (
      await h.runtime.resumeAs(
        "wf-refine-replay",
        "refine-dashboard",
        { eventType: "Replay", payload: null },
        { strategy: "operator-ack" }
      )
    ).waitForCompletion();
    expect(again.status).toBe("completed");
    expect(provider.calls).toBe(calls);
    expect(revised).toHaveBeenCalledTimes(2); // the runner re-ran...
    expect(used).toEqual(before); // ...and no tool or sandbox invocation happened beneath it
  });

  it("fails cleanly (ok=false) when the revision cannot be applied", async () => {
    const input = await head();
    setPlannerForTests(offlinePlanner().planner);
    const h = buildHarness({ flows: [RefineDashboardFlow] });
    // No tools offered: the refined plan's data wiring cannot validate, on both passes.
    const { output } = await runFlow<RefineFlowOutput>(h, RefineDashboardFlow, {
      ...input,
      tools: [],
    });
    expect(output.ok).toBe(false);
    expect(output.error).toBeTruthy();
    expect(output.experience).toBeUndefined();
  });
});
