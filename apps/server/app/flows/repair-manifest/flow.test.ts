import { describe, expect, it } from "vitest";
import { DOMAIN_TOOL_RAW, offlineComposeEffects } from "../../../test/fixtures";
import { buildHarness, runFlow } from "../../../test/loomHarness";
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
});
