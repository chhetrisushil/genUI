import type { DashboardSummary, GenerateResponse, PublicLayoutSchema } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// HTTP/API integration: the REAL server booted against the test DB in offline
// mode (deterministic generation), driven over HTTP. Covers auth, the generate
// round-trip, the RBAC matrix (alice owns; bob has no access), and the agent
// ask → agent-surface path. One server instance shared across the suite.

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let bob: ApiClient;

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  bob = apiClient(baseUrl, await login(baseUrl, "bob"));
}, 60_000);

afterAll(async () => {
  await close?.();
});

describe("health + auth", () => {
  it("GET /api/health is public and reports ready", async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", db: "ok", mcp: "ok" });
  });

  it("rejects an unauthenticated request", async () => {
    const res = await fetch(`${baseUrl}/api/dashboards`);
    expect(res.status).toBe(401);
  });

  it("rejects a bogus bearer token", async () => {
    const res = await apiClient(baseUrl, "not-a-real-token")("GET", "/api/dashboards");
    expect(res.status).toBe(401);
  });
});

describe("generate + dashboards + RBAC", () => {
  let dashboardId: string;

  it("generates a deterministic 6-widget dashboard (offline)", async () => {
    const out = await alice.json<GenerateResponse & { layout: PublicLayoutSchema }>(
      "POST",
      "/api/generate",
      { prompt: "sales & inventory overview", requestId: "req-api-test" }
    );
    expect(out.dashboardId).toBeTruthy();
    expect(out.layout.components).toHaveLength(6);
    expect(out.agentSummary).toMatch(/Offline fallback/i);
    dashboardId = out.dashboardId;
  });

  it("lists the dashboard for its owner", async () => {
    const { dashboards } = await alice.json<{ dashboards: DashboardSummary[] }>(
      "GET",
      "/api/dashboards"
    );
    expect(dashboards.some((d) => d.id === dashboardId)).toBe(true);
  });

  it("lets the owner fetch it, but denies a non-collaborator (403)", async () => {
    const ownerRes = await alice("GET", `/api/dashboards/${dashboardId}`);
    expect(ownerRes.status).toBe(200);

    const bobRes = await bob("GET", `/api/dashboards/${dashboardId}`);
    expect(bobRes.status).toBe(403); // bob is not an owner/collaborator

    const { dashboards } = await bob.json<{ dashboards: DashboardSummary[] }>(
      "GET",
      "/api/dashboards"
    );
    expect(dashboards.some((d) => d.id === dashboardId)).toBe(false); // not in bob's list
  });

  it("denies edit actions to a viewer without access (403)", async () => {
    const res = await bob("PATCH", `/api/dashboards/${dashboardId}/title`, { title: "hijacked" });
    expect(res.status).toBe(403);
  });

  it("records a restorable checkpoint from the generate", async () => {
    const { checkpoints } = await alice.json<{ checkpoints: { id: string }[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    expect(checkpoints.length).toBeGreaterThanOrEqual(1);
  });

  it("generates a page WITHIN an application — attaching it and grounding on-brand", async () => {
    const app = await alice.json<{ id: string }>("POST", "/api/applications", {
      name: "Brand App",
      slug: `brand-gen-${Date.now()}`,
    });
    await alice.json("POST", `/api/applications/${app.id}/style`, {
      tokens: { accent: "#e11d48" },
      guide: "Lead with the headline number.",
    });

    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "sales overview",
      requestId: `req-app-gen-${Date.now()}`,
      applicationId: app.id,
    });
    // The new page is created already attached to the application (a page of it).
    const { pages } = await alice.json<{ pages: DashboardSummary[] }>(
      "GET",
      `/api/applications/${app.id}/pages`
    );
    expect(pages.some((p) => p.id === gen.dashboardId)).toBe(true);
  });

  it("rejects generating into an application the caller does not own (404)", async () => {
    const app = await alice.json<{ id: string }>("POST", "/api/applications", {
      name: "Alice Only",
      slug: `alice-only-${Date.now()}`,
    });
    const res = await bob("POST", "/api/generate", {
      prompt: "sneaky",
      requestId: `req-steal-${Date.now()}`,
      applicationId: app.id,
    });
    expect(res.status).toBe(404);
  });
});

describe("agent ask → agent-surface panel", () => {
  let dashboardId: string;

  beforeAll(async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "overview",
      requestId: "req-ask-test",
    });
    dashboardId = gen.dashboardId;
  });

  it("parks the ask on a clarification gate, then answers on respond (offline stub)", async () => {
    const gate = await alice.json<{ status: string; executionId: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/ask`,
      { question: "which region leads?" }
    );
    expect(gate.status).toBe("gate");
    expect(gate.executionId).toBeTruthy();

    const answered = await alice.json<{ status: string; answer: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/respond`,
      { executionId: gate.executionId, values: { timeframe: "last 30 days", focus: "" } }
    );
    expect(answered.status).toBe("answered");
    expect(answered.answer).toBeTruthy();

    // The analyst turn authored a durable A2UI answer panel on the agent surface.
    const surface = await alice.json<{ surface: { panels?: Record<string, unknown> } }>(
      "GET",
      `/api/dashboards/${dashboardId}/agent-surface`
    );
    expect(Object.keys(surface.surface.panels ?? {})).toHaveLength(1);
  });
});
