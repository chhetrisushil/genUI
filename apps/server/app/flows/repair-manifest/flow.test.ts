import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW, offlineComposeEffects } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
import { registerUserWidget, unregisterUserWidget } from "../../compose/catalogue";
import { RepairManifestFlow } from "./flow";
import type { RepairFlowInput, RepairFlowOutput } from "./flow";

// Integration test for repair-manifest (the only place an LLM re-enters at
// hydration time). A broken reshape + a live raw sample → LLM_REPAIR (offline:
// the known-good reshape script) → PROVEN in the real QuickJS sandbox against the
// canonical gate before acceptance.

describe("repair-manifest — drift repair proven in the sandbox", () => {
  it("writes a reshape and proves it produces the widget's canonical shape", async () => {
    const h = buildHarness({
      flows: [RepairManifestFlow],
      registerEffects: offlineComposeEffects,
    });
    const input: RepairFlowInput = {
      tool: "sales.summary",
      componentType: "metric_card",
      oldScript: "(() => { throw new Error('drifted') })()",
      rawSample: DOMAIN_TOOL_RAW["sales.summary"],
      nowIso: "2026-01-15T00:00:00.000Z",
    };
    const { output } = await runFlow<RepairFlowOutput>(h, RepairManifestFlow, input);

    expect(output.ok).toBe(true);
    expect(output.reshapeScript).toBeTruthy();
    expect((output.shaped as { type?: string })?.type).toBe("metric"); // metric_card gate
  });

  // A drifted USER component repairs against its OWNER-scoped contract, not "unknown".
  describe("owner-scoped user component", () => {
    const OWNER = "alice";
    beforeAll(() => {
      registerUserWidget(OWNER, {
        type: "fancy_gauge",
        canonicalShape: "metric",
        shape: '{ "type": "metric", "value": number, "unit"?: string, "label"?: string }',
        goodFor: "a custom KPI gauge",
        defaultSize: { w: 4, h: 2 },
        render: { kind: "code", code: "root.textContent = data.value" },
      });
    });
    afterAll(() => unregisterUserWidget(OWNER, "fancy_gauge"));

    it("proves the repair against the owner component's shape (metric)", async () => {
      const h = buildHarness({
        flows: [RepairManifestFlow],
        registerEffects: offlineComposeEffects,
      });
      const { output } = await runFlow<RepairFlowOutput>(h, RepairManifestFlow, {
        tool: "sales.summary",
        componentType: "fancy_gauge",
        oldScript: "(() => { throw new Error('drifted') })()",
        rawSample: DOMAIN_TOOL_RAW["sales.summary"],
        nowIso: "2026-01-15T00:00:00.000Z",
        ownerId: OWNER,
      });
      expect(output.ok).toBe(true);
      expect((output.shaped as { type?: string })?.type).toBe("metric");
    });
  });
});
