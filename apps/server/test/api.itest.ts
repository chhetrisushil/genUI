import type { DashboardSummary, GenerateResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { experienceOf } from "../app/services/experience";
import { getHead, saveCheckpoint } from "../app/store/dashboards";
import { ensureDurableContent, headView } from "./headView";
import { expectNoLegacyLayout } from "./noLayout";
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
  ensureDurableContent();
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

  it("GET /api/auth/mode is public and reports the demo (open) mode, nothing else", async () => {
    const res = await fetch(`${baseUrl}/api/auth/mode`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authMode: "open" });
  });

  it("POST /api/auth/login: 200 is no-store; a literal null body is a 400, not a 500", async () => {
    const post = (body: string) =>
      fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    const ok = await post(JSON.stringify({ userId: "alice" }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect((await post("null")).status).toBe(400);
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
    const out = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "sales & inventory overview",
      requestId: "req-api-test",
    });
    expect(out.dashboardId).toBeTruthy();
    expectNoLegacyLayout(out, "POST /api/generate");
    expect((await headView(out.dashboardId)).widgets).toHaveLength(6);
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

  it("serves the history drawer without a checkpoint's dashboard fields", async () => {
    // `fields` holds untranslated MessageLike values (localizeGenerated rewrites only the
    // layout) and is not part of CheckpointDetail: the route must strip it.
    const head = await getHead(dashboardId);
    if (!head) throw new Error("no head checkpoint");
    const ce = await experienceOf(head);
    if (!ce) throw new Error("head has no Experience");
    const detached = await saveCheckpoint({
      dashboardId,
      kind: "prompt",
      label: "with fields",
      experience: { ...ce.experience, versionHash: "", parents: [ce.versionHash] },
      fields: { title: "Untranslated" },
      advanceHead: false,
    });
    const { checkpoints } = await alice.json<{ checkpoints: Record<string, unknown>[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    expect(checkpoints.some((c) => c.id === detached.id)).toBe(true);
    for (const c of checkpoints) expect(c).not.toHaveProperty("fields");
    expectNoLegacyLayout({ checkpoints }, "GET checkpoints");
  });

  it("refuses a loom-ui Operation a widget may not apply (400) on the layout PATCH and writes nothing", async () => {
    const before = await alice.json<{ checkpoints: unknown[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    // The head is an Experience (generated in 6.1), so an Operation is folded — and refused
    // here: it names a node that does not exist. (A head that stayed legacy answers 409
    // not-migrated instead: dashboards-experience.itest.ts.)
    for (const ops of [
      [{ type: "removeNode", nodeId: "x" }],
      [{ type: "removeProvider", handle: "x" }],
      [{ type: "nonsense" }],
    ]) {
      const res = await alice("PATCH", `/api/dashboards/${dashboardId}/layout`, {
        ops,
        label: "op",
      });
      expect(res.status).toBe(400);
    }
    // A malformed op (null, a primitive) or a non-array `ops` is the client's error: 400, never 500.
    for (const ops of [[null], [42], ["op"], { op: "remove" }]) {
      const bad = await alice("PATCH", `/api/dashboards/${dashboardId}/layout`, {
        ops,
        label: "bad",
      });
      expect(bad.status).toBe(400);
    }
    const after = await alice.json<{ checkpoints: unknown[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    expect(after.checkpoints).toHaveLength(before.checkpoints.length);
  });

  it("stamps each agent reply with its server response time", async () => {
    await alice.json("POST", `/api/dashboards/${dashboardId}/refine`, {
      prompt: "add a note summarizing the dashboard",
      requestId: `req-time-${Date.now()}`,
    });
    const { messages } = await alice.json<{
      messages: { author: string; durationMs?: number }[];
    }>("GET", `/api/dashboards/${dashboardId}/chat`);
    // The generation summary AND the refine reply each carry a response time.
    const agentTimes = messages.filter((m) => m.author === "agent").map((m) => m.durationMs);
    expect(agentTimes.length).toBeGreaterThanOrEqual(2);
    expect(agentTimes.every((d) => typeof d === "number" && d >= 0)).toBe(true);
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

  it("rejects an invalid gate submission server-side, then accepts a corrected one", async () => {
    const gate = await alice.json<{ status: string; executionId: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/ask`,
      { question: "which region leads?" }
    );
    expect(gate.status).toBe("gate");

    // A value outside the form's options must NOT resume the workflow — the server
    // is authoritative even though the client also validates. The gate stays parked.
    const bad = await alice.json<{
      status: string;
      errors?: { field: string }[];
      executionId?: string;
    }>("POST", `/api/dashboards/${dashboardId}/respond`, {
      executionId: gate.executionId,
      values: { timeframe: "whenever" },
    });
    expect(bad.status).toBe("invalid");
    expect(bad.errors?.some((e) => e.field === "timeframe")).toBe(true);

    // The same run is still resumable with corrected values.
    const good = await alice.json<{ status: string }>(
      "POST",
      `/api/dashboards/${dashboardId}/respond`,
      { executionId: gate.executionId, values: { timeframe: "last 7 days", focus: "" } }
    );
    expect(good.status).toBe("answered");
  });
});

describe("interactive control-panel filters (hydrate param overrides)", () => {
  type Res = {
    results: {
      componentId: string;
      status: string;
      data?: { type?: string; series?: { points?: unknown[] }[] };
    }[];
  };

  it("a param override re-scopes the widgets that declare it, in place", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "sales overview",
      requestId: `req-controls-${Date.now()}`,
    });
    const { requests } = await headView(gen.dashboardId);

    const hydrate = (params?: Record<string, unknown>) =>
      alice.json<Res>("POST", "/api/hydrate", {
        dashboardId: gen.dashboardId,
        batchId: `b-${Date.now()}`,
        requests,
        ...(params && { params }),
      });

    // Count each timeseries widget's data points (bucketed by granularity).
    const points = (r: Res) =>
      new Map(
        r.results
          .filter((x) => x.data?.type === "timeseries")
          .map((x) => [x.componentId, x.data?.series?.[0]?.points?.length ?? 0])
      );

    const base = points(await hydrate()); // baked "day" granularity over ~30d
    const weekly = points(await hydrate({ granularity: "week" }));

    // A timeseries widget declares a `granularity` param → overriding day→week
    // re-buckets it to far fewer points, in place. (A brittle-free lower bound: a
    // month of daily buckets is >10; weekly is ≤6.)
    const rebucketed = [...base].some(
      ([id, n]) => n > 10 && (weekly.get(id) ?? 0) > 0 && (weekly.get(id) ?? 0) < n
    );
    expect(rebucketed).toBe(true);
  });

  it("ignores an override for a param no widget declares (no error, unchanged)", async () => {
    const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "sales overview",
      requestId: `req-controls-noop-${Date.now()}`,
    });
    const { requests } = await headView(gen.dashboardId);
    const res = await alice.json<Res>("POST", "/api/hydrate", {
      dashboardId: gen.dashboardId,
      batchId: `b-noop-${Date.now()}`,
      requests,
      params: { nonexistent_param: "whatever" },
    });
    // Every widget still hydrates successfully — an unknown filter is inert.
    expect(res.results.every((r) => r.status === "SUCCESS" || r.status === "REPAIRED")).toBe(true);
  });
});
