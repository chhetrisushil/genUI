import type { CommentInfo, GenerateResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_LOOM_URL } from "./db";
import { headView } from "./headView";
import { assertNoLegacyHashesOn } from "./legacyHashCensus";
import { expectNoLegacyLayout } from "./noLayout";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Broader API surface against the booted server (offline, seeded): refine,
// checkpoint restore/fork, comments, publish lifecycle, and the admin tool hooks —
// each with its RBAC denial (alice owns; bob has no access; bob is not admin).

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let bob: ApiClient;
let dashId: string;
let checkpointId: string;
let componentId: string;

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  bob = apiClient(baseUrl, await login(baseUrl, "bob"));

  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "matrix-gen",
  });
  dashId = gen.dashboardId;
  expectNoLegacyLayout(gen, "POST /api/generate");
  componentId = (await headView(dashId)).widgets[0]?.id as string;
  const { checkpoints } = await alice.json<{ checkpoints: { id: string }[] }>(
    "GET",
    `/api/dashboards/${dashId}/checkpoints`
  );
  checkpointId = checkpoints[0].id;
}, 60_000);

afterAll(async () => {
  await close?.();
  // G-H (runtime): every route in the matrix has run; no legacy v_<sha1> may remain anywhere.
  await assertNoLegacyHashesOn(TEST_LOOM_URL);
});

describe("refine", () => {
  it("refines the dashboard for the owner (offline → a checkpoint, and no layout)", async () => {
    const out = await alice.json<{ checkpointId?: string }>(
      "POST",
      `/api/dashboards/${dashId}/refine`,
      { prompt: "focus on EMEA region", requestId: "matrix-refine" }
    );
    expectNoLegacyLayout(out, "POST refine");
    expect(out.checkpointId).toBeTruthy();
  });

  it("denies refine to a non-collaborator (403)", async () => {
    const res = await bob("POST", `/api/dashboards/${dashId}/refine`, {
      prompt: "hijack",
      requestId: "x",
    });
    expect(res.status).toBe(403);
  });
});

describe("checkpoints", () => {
  it("restores a checkpoint (owner)", async () => {
    const out = await alice.json<{ checkpointId: string }>(
      "POST",
      `/api/dashboards/${dashId}/checkpoints/${checkpointId}/restore`
    );
    expectNoLegacyLayout(out, "POST restore");
    expect(out.checkpointId).toBeTruthy();
  });

  it("forks a checkpoint into a new dashboard the forker owns", async () => {
    const { dashboardId: forkId } = await alice.json<{ dashboardId: string }>(
      "POST",
      `/api/dashboards/${dashId}/checkpoints/${checkpointId}/fork`
    );
    expect(forkId).toBeTruthy();
    expect(forkId).not.toBe(dashId);
    const detail = await alice("GET", `/api/dashboards/${forkId}`);
    expect(detail.status).toBe(200); // the fork is owned by alice
  });
});

describe("comments", () => {
  it("adds, lists, and resolves a comment (owner)", async () => {
    const comment = await alice.json<CommentInfo>("POST", `/api/dashboards/${dashId}/comments`, {
      componentId,
      body: "why is EMEA down?",
    });
    expect(comment.id).toBeTruthy();

    const { comments } = await alice.json<{ comments: CommentInfo[] }>(
      "GET",
      `/api/dashboards/${dashId}/comments`
    );
    expect(comments.some((c) => c.id === comment.id)).toBe(true);

    const resolved = await alice(
      "POST",
      `/api/dashboards/${dashId}/comments/${comment.id}/resolve`
    );
    expect(resolved.status).toBe(200);
  });

  it("denies commenting to a non-collaborator (403)", async () => {
    const res = await bob("POST", `/api/dashboards/${dashId}/comments`, {
      componentId: null,
      body: "nope",
    });
    expect(res.status).toBe(403);
  });
});

describe("publish lifecycle", () => {
  it("publishes and unpublishes for a manager", async () => {
    expect((await alice("POST", `/api/dashboards/${dashId}/publish`)).status).toBe(200);
    expect((await alice("POST", `/api/dashboards/${dashId}/unpublish`)).status).toBe(200);
  });

  it("denies publish to a non-manager (403)", async () => {
    expect((await bob("POST", `/api/dashboards/${dashId}/publish`)).status).toBe(403);
  });
});

describe("admin tool hooks", () => {
  it("lets an admin inject the forecast tool and drift the summary tool", async () => {
    const forecast = await alice.json<{ added: boolean; tool: string }>(
      "POST",
      "/api/admin/tools/add-forecast"
    );
    expect(forecast.tool).toBe("sales.forecast");
    const drift = await alice.json<{ drifted: boolean; tool: string }>(
      "POST",
      "/api/admin/tools/drift-summary"
    );
    expect(drift.tool).toBe("sales.summary");
  });

  it("denies the admin hooks to a non-admin (403)", async () => {
    expect((await bob("POST", "/api/admin/tools/add-forecast")).status).toBe(403);
  });
});
