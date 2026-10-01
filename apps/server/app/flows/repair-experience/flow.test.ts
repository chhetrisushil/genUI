import type { Experience } from "@loom-ui/core";
import { executeProvider } from "@loom-ui/hydration";
import { unwrapTainted } from "@loom/classify";
import type { LlmRequest, LlmResponse } from "@loom/llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { offlineTools } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { kindForShape } from "../../experience/catalog";
import { artifactsToExperience, blockingFindings } from "../../experience/convert";
import { legacyFixtures } from "../../experience/fixtures.test-support";
import { namedReshapers } from "../../experience/reshapers";
import { OfflineLlmProvider } from "../../llm/offline";
import { setPlannerForTests } from "../../planner/instance";
import { countToolInvocations, offlinePlanner } from "../../planner/testing.test-support";
import { scripts } from "../../wiring";
import { RepairExperienceFlow } from "./flow";
import type { RepairExperienceInput, RepairExperienceOutput } from "./flow";

// repair-experience through loom's real orchestration: output drift captured by a real
// `executeProvider(…, { captureSample: true })`, repaired by ONE decision around `reviseForDrift`
// over GenuiPlanner. The offline plan's `stock_status` is a DEPENDENT widget — its graph is
// `sales.top_products` → `inventory.levels` — so this is also the G4 case: the repair is authored
// from the TERMINAL step's sample, never the upstream step's.

afterEach(() => setPlannerForTests(undefined));

const NOW = "2026-01-15T00:00:00.000Z";
// A status widget's script that returns a BARS value: it fails the Status contract.
const WRONG_SHAPE =
  '(() => ({ type: "bars", unit: "items", bars: input.items.map(i => ({ label: i.sku, value: i.qty })) }))()';
const STATUS_SCRIPT =
  '(() => ({ type: "status", level: input.items.length > 0 ? "ok" : "warning", headline: input.items.length + " position(s)" }))()';

/** The offline model, with the drift-repair reply scripted and every repair request recorded. */
function scriptedRepair() {
  const inner = new OfflineLlmProvider();
  const repairs: { tool: string; user: string }[] = [];
  return {
    repairs,
    complete: async (req: LlmRequest): Promise<LlmResponse> => {
      if (/schema-drift repair agent/.test(req.system ?? "")) {
        const user = req.messages.map((m) => String(unwrapTainted(m.content))).join("\n");
        repairs.push({ tool: /(?:TARGET )?TOOL:\s*([^\n]+)/.exec(user)?.[1]?.trim() ?? "", user });
        return {
          content: JSON.stringify({ reshapeScript: STATUS_SCRIPT }),
          stopReason: "end_turn",
        } as LlmResponse;
      }
      return inner.complete(req);
    },
  };
}

/** The offline head with `stock_status`'s script swapped for one returning the wrong shape. */
async function drifting() {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  const manifest = {
    nodes: fx.manifest.nodes.map((n) =>
      n.componentId === "stock_status" ? { ...n, reshape: { script: WRONG_SHAPE } } : n
    ),
  };
  const conv = artifactsToExperience({
    dashboardId: "dash_1",
    ownerId: "alice",
    layout: fx.layout,
    manifest,
    intent: { objective: "x", source: "user" },
    meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
  });
  if (conv.experience === undefined || blockingFindings(conv.findings).length > 0)
    throw new Error("fixture did not convert");
  for (const [, src] of conv.scripts) await scripts.put(new TextEncoder().encode(src));
  const handle = fx.manifest.nodes.find((n) => n.componentId === "stock_status")!.outputHandle;
  return { exp: conv.experience, conv, handle };
}

const KINDS = [kindForShape("status") as string];

describe("repair-experience — head repair through reviseForDrift", () => {
  it("repairs a DEPENDENT widget from its terminal step's sample (G4), as one decision", async () => {
    const model = scriptedRepair();
    const { planner, fx } = offlinePlanner(model);
    setPlannerForTests(planner);
    const { exp, conv, handle } = await drifting();
    // Two steps: sales.top_products feeds inventory.levels.
    const graph = exp.providers[handle]!.executionGraph;
    expect(graph.map((s) => s.toolName)).toEqual(["sales.top_products", "inventory.levels"]);

    // The drift hydration reports: real execution, sample captured.
    const outcome = await executeProvider(exp.providers[handle], {
      invoker: fx,
      kinds: KINDS,
      reshapers: namedReshapers,
      captureSample: true,
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.drift).toEqual([
      expect.objectContaining({ kind: "output", handle, stepId: graph[1]!.stepId }),
    ]);

    const input: RepairExperienceInput = {
      userId: "alice",
      blueprintId: "dash_1",
      experience: exp,
      fields: conv.fields,
      scripts: Object.fromEntries(conv.scripts),
      drift: outcome.drift,
      pins: [],
      tools: offlineTools(),
      nowIso: NOW,
    };
    const h = buildHarness({ flows: [RepairExperienceFlow] });
    const { output } = await runFlow<RepairExperienceOutput>(
      h,
      RepairExperienceFlow,
      input,
      "wf-repair"
    );

    expect(output.ok).toBe(true);
    // The model was shown the TERMINAL step's tool and output: inventory.levels', not
    // sales.top_products'.
    expect(model.repairs).toHaveLength(1);
    expect(model.repairs[0]!.tool).toBe("inventory.levels");
    const shown = model.repairs[0]!.user;
    expect(shown).toContain('origin="mcp:inventory.levels"');
    expect(shown).toContain('"items":[');
    expect(shown).not.toContain("sales.top_products");
    expect(shown).not.toContain('"rows":[');
    // The materialized remapProvider targets stock_status's handle and a proven QuickJS script.
    expect(output.ops).toHaveLength(1);
    const [remap] = output.ops!;
    expect(remap!.handle).toBe(handle);
    expect(remap!.spec.reshaping.engine).toBe("QuickJS");
    expect(output.scripts?.[remap!.spec.reshaping.scriptRef]).toBe(STATUS_SCRIPT);
    // The folded head is the NEXT version, and its provider now serves a valid Status value.
    const repaired = output.experience as Experience;
    expect(repaired.parents).toEqual([exp.versionHash]);
    expect(repaired.providers[handle]!.reshaping.scriptRef).toBe(remap!.spec.reshaping.scriptRef);
    const again = await executeProvider(repaired.providers[handle], {
      invoker: fx,
      kinds: KINDS,
      reshapers: namedReshapers,
    });
    expect(again.ok).toBe(true);
    // ONE decision; EXPERIENCE_COMPOSED recorded inside the execution.
    const events = await h.eventStore.read("wf-repair");
    expect(events.filter((e) => e.eventType === "DECISION_RECORDED")).toHaveLength(1);
    expect(events.filter((e) => e.eventType === "EXPERIENCE_COMPOSED")).toHaveLength(1);
  });

  it("a replayed repair calls no model and no tool", async () => {
    const model = scriptedRepair();
    const { planner, provider, fx } = offlinePlanner(model);
    setPlannerForTests(planner);
    const { exp, conv, handle } = await drifting();
    const outcome = await executeProvider(exp.providers[handle], {
      invoker: fx,
      kinds: KINDS,
      reshapers: namedReshapers,
      captureSample: true,
    });
    if (outcome.ok) throw new Error("expected drift");
    // Counted from here: the drift sample above is the test's own, not the flow's.
    const revised = vi.spyOn(planner, "reviseDashboard");
    const used = countToolInvocations(fx);
    const h = buildHarness({ flows: [RepairExperienceFlow] });
    await runFlow<RepairExperienceOutput>(
      h,
      RepairExperienceFlow,
      {
        userId: "alice",
        blueprintId: "dash_1",
        experience: exp,
        fields: conv.fields,
        scripts: Object.fromEntries(conv.scripts),
        drift: outcome.drift,
        pins: [],
        tools: offlineTools(),
        nowIso: NOW,
      },
      "wf-repair-replay"
    );
    const calls = provider.calls;
    expect(calls).toBeGreaterThan(0);
    expect(revised).toHaveBeenCalledTimes(1);
    expect(used.sandbox).toBeGreaterThan(0); // the control: the first run proved a script
    const before = { ...used };
    const again = await (
      await h.runtime.resumeAs(
        "wf-repair-replay",
        "repair-experience",
        { eventType: "Replay", payload: null },
        { strategy: "operator-ack" }
      )
    ).waitForCompletion();
    expect(again.status).toBe("completed");
    expect(provider.calls).toBe(calls);
    expect(revised).toHaveBeenCalledTimes(2); // the runner re-ran...
    expect(used).toEqual(before); // ...with no tool or sandbox invocation beneath it
  });

  it("leaves a handle with no sample of its own unrepaired and says so", async () => {
    const model = scriptedRepair();
    setPlannerForTests(offlinePlanner(model).planner);
    const { exp, conv, handle } = await drifting();
    const graph = exp.providers[handle]!.executionGraph;
    const h = buildHarness({ flows: [RepairExperienceFlow] });
    const { output } = await runFlow<RepairExperienceOutput>(h, RepairExperienceFlow, {
      userId: "alice",
      blueprintId: "dash_1",
      experience: exp,
      fields: conv.fields,
      scripts: Object.fromEntries(conv.scripts),
      // The same record WITHOUT its sample: nothing to author a path against.
      drift: [
        {
          kind: "output",
          handle,
          stepId: graph[1]!.stepId,
          toolName: "inventory.levels",
          expected: "contract:Status",
          observed: "sh-observed",
        },
      ],
      pins: [],
      tools: offlineTools(),
      nowIso: NOW,
    } satisfies RepairExperienceInput);
    expect(output.ok).toBe(false);
    expect(output.unrepaired?.join(" ")).toMatch(/repair-unsampled/);
    expect(model.repairs).toHaveLength(0); // no model call was made for it
  });
});
