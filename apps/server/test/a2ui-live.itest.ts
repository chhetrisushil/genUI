import type { GenerateResponse, UserComponentInput } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getHead } from "../app/store/dashboards";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// OPT-IN live-LLM verification. Skipped unless GENUI_LIVE_LLM=1 (and a real key is
// in the repo .env), so the hermetic suite is unaffected. It closes the one A2UI
// gap the offline suite CAN'T cover: that the composer AUTONOMOUSLY reaches for an
// owner-registered custom component when the prompt calls for it (offline
// generation is deterministic + prompt-independent, so it never picks one).
//
//   pnpm --filter @genui/server exec vitest run --config vitest.integration.config.ts \
//     test/a2ui-live.itest.ts     # with GENUI_LIVE_LLM=1

const LIVE = process.env.GENUI_LIVE_LLM === "1";

const GAUGE: UserComponentInput = {
  type: "revenue_gauge",
  title: "Revenue gauge",
  goodFor:
    "THE component for showing a single KPI as a circular gauge/dial — always prefer this over metric_card when the user asks for a gauge or a dial.",
  dataShape: "metric",
  defaultSize: { w: 4, h: 4 },
  render: {
    kind: "code",
    code: "root.textContent = String(data.value) + ' ' + (data.unit || '')",
  },
};

describe.skipIf(!LIVE)("A2UI live-LLM — composer chooses an owner-registered component", () => {
  let baseUrl: string;
  let close: () => Promise<void>;
  let alice: ApiClient;

  beforeAll(async () => {
    const server = await startTestServer({ offline: false }); // real Gemini
    baseUrl = server.baseUrl;
    close = server.close;
    alice = apiClient(baseUrl, await login(baseUrl, "alice"));
    await alice.json("POST", "/api/components", GAUGE); // owner-scoped registration
  }, 60_000);

  afterAll(async () => {
    await close?.();
  });

  it("composes a dashboard using the custom revenue_gauge for a gauge prompt", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "Show total revenue for the last 30 days as a single large circular gauge.",
      requestId: `live-${Date.now()}`,
    });
    // If Gemini was unavailable the deterministic offline plan (built-ins only) is
    // returned — surface that clearly instead of a confusing missing-type failure.
    expect(gen.agentSummary, "Gemini unavailable — got the offline fallback").not.toMatch(
      /Offline fallback/i
    );
    const types = ((await getHead(gen.dashboardId))?.layout.components ?? []).map((c) => c.type);
    expect(types, `composed component types: ${types.join(", ")}`).toContain("revenue_gauge");
  }, 120_000);
});
