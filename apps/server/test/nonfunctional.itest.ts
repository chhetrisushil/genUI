import type { GenerateResponse, ShareResponse, SharedViewResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Non-functional coverage against the booted server: a security/IDOR sweep (share
// tokens are scoped to their dashboard; cross-dashboard use is denied) and a perf
// smoke (generous budgets that catch gross regressions / hangs, not micro-perf).

let baseUrl: string;
let close: () => Promise<void>;
let aliceToken: string;
let alice: ApiClient;
let bobToken: string;
let dashA: string;
let dashB: string;

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  aliceToken = await login(baseUrl, "alice");
  alice = apiClient(baseUrl, aliceToken);
  bobToken = await login(baseUrl, "bob");
  // Two dashboards owned by alice, for the cross-dashboard IDOR check.
  const genA = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "dashboard A",
    requestId: "nf-a",
  });
  const genB = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "dashboard B",
    requestId: "nf-b",
  });
  dashA = genA.dashboardId;
  dashB = genB.dashboardId;
}, 60_000);

afterAll(async () => {
  await close?.();
});

const withShareToken = (bearer: string, token: string, path: string): Promise<Response> =>
  fetch(`${baseUrl}${path}`, {
    headers: { authorization: `Bearer ${bearer}`, "x-share-token": token },
  });

describe("security — share-token scoping (IDOR)", () => {
  let shareToken: string;

  it("an owner can mint a live share link", async () => {
    const share = await alice.json<ShareResponse>("POST", `/api/dashboards/${dashA}/share`, {
      mode: "live",
      access: "review",
    });
    expect(share.token).toBeTruthy();
    expect(share.access).toBe("review");
    shareToken = share.token;
  });

  it("caps a snapshot share at review even when edit is requested", async () => {
    const share = await alice.json<ShareResponse>("POST", `/api/dashboards/${dashA}/share`, {
      mode: "snapshot",
      access: "edit",
    });
    expect(share.access).toBe("review");
  });

  it("serves the shared view for a valid token (recipient identity)", async () => {
    // The shared view uses the recipient's identity, so it sits behind the auth
    // gate — bob is authenticated; the token in the path grants the view.
    const res = await fetch(`${baseUrl}/api/shared/${shareToken}`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as SharedViewResponse).dashboardId).toBe(dashA);
  });

  it("404s for a bogus share token", async () => {
    const res = await fetch(`${baseUrl}/api/shared/does-not-exist`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(res.status).toBe(404);
  });

  it("grants a non-owner review access to the SHARED dashboard via the token", async () => {
    const res = await withShareToken(bobToken, shareToken, `/api/dashboards/${dashA}`);
    expect(res.status).toBe(200); // bob + A's token → review on A
  });

  it("does NOT let A's token unlock a DIFFERENT dashboard (IDOR guard)", async () => {
    const res = await withShareToken(bobToken, shareToken, `/api/dashboards/${dashB}`);
    expect(res.status).toBe(403); // token is scoped to dashA; B stays denied
  });

  it("still denies edit actions on the shared dashboard (review is read-only)", async () => {
    const res = await fetch(`${baseUrl}/api/dashboards/${dashA}/title`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${bobToken}`,
        "x-share-token": shareToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "hijacked" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("perf smoke (generous budgets — catches gross regressions/hangs)", () => {
  it("health responds well under budget", async () => {
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/health`);
    const ms = Date.now() - t0;
    expect(res.status).toBe(200);
    expect(ms).toBeLessThan(2_000);
  });

  it("an offline generate completes within budget", async () => {
    const t0 = Date.now();
    await alice.json<GenerateResponse>("POST", "/api/generate", {
      prompt: "perf smoke",
      requestId: `nf-perf-${Date.now()}`,
    });
    const ms = Date.now() - t0;
    console.log(`[perf] offline generate: ${ms}ms`);
    expect(ms).toBeLessThan(30_000); // offline is deterministic; 30s guards a hang
  });
});
