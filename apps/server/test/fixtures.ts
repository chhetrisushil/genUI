import type { EffectRuntime } from "@loomwork/effect-runtime";
import type { LlmProvider } from "@loomwork/llm";
import { registerSandboxEval } from "@loomwork/plugin-sandbox";
import { registerLlmEffects } from "../app/llm/effects";
import { OfflineLlmProvider } from "../app/llm/offline";
import { SANDBOX_LIMITS, type ToolInfo, scripts } from "../app/wiring";
import { fakeMcpInvoke } from "./loomHarness";

// ── Compose-flow fixtures (generate / refine / remap / repair) ───────────────
// The offline provider emits a fixed 6-widget "sales & inventory" plan; these are
// the backend-native raw outputs (cents, snake_case) for the 5 tools it wires,
// shaped so the built-in reshapers AND the offline reshape scripts produce valid
// canonical shapes. Lets validatePlan run end-to-end with no DB and no live model.

export const DOMAIN_TOOL_RAW: Record<string, unknown> = {
  "sales.revenue_timeseries": {
    buckets: [
      { ts: "2026-01-01", gross_cents: 1_200_000, order_count: 120 },
      { ts: "2026-01-02", gross_cents: 980_000, order_count: 95 },
    ],
  },
  "sales.summary": {
    gross_cents: 4_200_000,
    orders: 12_432,
    aov_cents: 33_787,
    delta_pct_vs_prev: -14.9,
  },
  // One item below reorder_point so the offline stock_status script yields "warning".
  "inventory.levels": {
    items: [
      {
        sku: "SKU-ALPHA",
        name: "Alpha",
        warehouse: "Reno",
        region: "NA",
        qty: 4,
        reorder_point: 10,
      },
      {
        sku: "SKU-BRAVO",
        name: "Bravo",
        warehouse: "Columbus",
        region: "NA",
        qty: 40,
        reorder_point: 10,
      },
    ],
  },
  "sales.revenue_by_region": {
    rows: [
      { region: "NA", gross_cents: 2_000_000 },
      { region: "EMEA", gross_cents: 1_100_000 },
    ],
  },
  "sales.top_products": {
    rows: [
      { sku: "SKU-ALPHA", name: "Alpha", category: "Widgets", units: 320, gross_cents: 900_000 },
      { sku: "SKU-BRAVO", name: "Bravo", category: "Gadgets", units: 210, gross_cents: 600_000 },
    ],
  },
};

/** ToolInfo[] for the offline plan's tools — validatePlan checks tool existence
 * and pins the schema hash into the manifest. */
export function offlineTools(): ToolInfo[] {
  return Object.keys(DOMAIN_TOOL_RAW).map((name) => ({
    name,
    description: name,
    inputSchema: {},
    schemaHash: `hash-${name}`,
  }));
}

/** Register the offline compose stack on an EffectRuntime: offline LLM effects +
 * faked mcp.invoke (canned raw) + the REAL QuickJS sandbox (reshape scripts run
 * for real, against the shared wiring `scripts` content store that ensureScript
 * writes to). */
export function offlineComposeEffects(
  fx: EffectRuntime,
  provider: LlmProvider = new OfflineLlmProvider()
): void {
  registerLlmEffects(fx, provider);
  fakeMcpInvoke(DOMAIN_TOOL_RAW)(fx);
  // The SAME ceilings production runs under — a test that passes against looser
  // limits than the server enforces is not evidence about the server.
  registerSandboxEval(fx, scripts, { limits: SANDBOX_LIMITS });
}
