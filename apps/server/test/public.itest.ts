import type { GenerateResponse, PublicPageResponse, PublishResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { flattenWidgets } from "../app/experience/blueprintWidgets";
import { type ApiClient, apiClient, hydrateRequestsOf, login, startTestServer } from "./server";

// Public serving: a published page is reachable, hydratable, and iframe-able with
// NO authentication (the unguessable published-link token is the grant), and the
// private manifest never crosses the wire. Setup uses the authed API; the public
// assertions use RAW fetch with NO Authorization header.

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let slug: string;
let token: string;
let pageId: string;
let appId: string;

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));

  // Create an application, author a page (offline generate), attach it, publish it.
  slug = `pub-${Date.now()}`;
  appId = (
    await alice.json<{ id: string }>("POST", "/api/applications", { name: "Public App", slug })
  ).id;
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "pub-gen",
  });
  pageId = gen.dashboardId;
  await alice.json("PATCH", `/api/dashboards/${pageId}/application`, { applicationId: appId });
  await alice.json("POST", `/api/applications/${appId}/nav`, {
    nav: [{ dashboardId: pageId, label: "Overview" }],
  });
  const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${pageId}/publish`);
  token = pub.publicToken!;
  expect(token).toBeTruthy();
  expect(pub.publicUrl).toBe(`/p/${token}`);
}, 60_000);

afterAll(async () => {
  await close?.();
});

describe("public page serving (no auth)", () => {
  it("serves the published layout to an anonymous caller, without the private manifest", async () => {
    const res = await fetch(`${baseUrl}/api/public/pages/${token}`); // no Authorization header
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("content-security-policy")).toMatch(/frame-ancestors/);

    const page = (await res.json()) as PublicPageResponse & { private_manifest?: unknown };
    expect(page.dashboardId).toBe(pageId);
    // The viewer gets the compiled Blueprint alone — no legacy layout rides beside it (R1).
    expect(flattenWidgets(page.blueprint).length).toBeGreaterThan(0);
    expect((page as { layout?: unknown }).layout).toBeUndefined();
    expect(page.title).toBe(page.dashboard.title);
    expect(page.private_manifest).toBeUndefined(); // NFR1: tools/params never cross the wire
    expect(JSON.stringify(page)).not.toMatch(/sales\.summary|opaqueHandle.*tool/);
  });

  it("hydrates the page's opaque handles anonymously (under the publisher's identity)", async () => {
    const page = (await (
      await fetch(`${baseUrl}/api/public/pages/${token}`)
    ).json()) as PublicPageResponse;
    const requests = hydrateRequestsOf(page.blueprint);
    expect(requests.length).toBeGreaterThan(0);

    const res = await fetch(`${baseUrl}/api/public/pages/${token}/hydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests }),
    });
    expect(res.status).toBe(200);
    const hydrated = (await res.json()) as { results: { status: string }[] };
    expect(hydrated.results.length).toBe(requests.length);
    expect(hydrated.results.some((r) => r.status === "SUCCESS")).toBe(true);
  });

  it("includes the application's brand tokens (live, no republish)", async () => {
    await alice.json("POST", `/api/applications/${appId}/style`, {
      tokens: { accent: "#e11d48", bg: "#1a1a2e" },
      guide: "on brand",
    });
    const page = (await (await fetch(`${baseUrl}/api/public/pages/${token}`)).json()) as {
      style?: Record<string, string>;
    };
    expect(page.style).toEqual({ accent: "#e11d48", bg: "#1a1a2e" });
  });

  it("exposes the application nav manifest (published pages only)", async () => {
    const { nav } = await (await fetch(`${baseUrl}/api/public/apps/${slug}/nav`)).json();
    expect(nav).toEqual([expect.objectContaining({ label: "Overview", token })]);
  });

  it("404s a bogus token, and a page once it is unpublished", async () => {
    expect((await fetch(`${baseUrl}/api/public/pages/does-not-exist`)).status).toBe(404);
    await alice.json("POST", `/api/dashboards/${pageId}/unpublish`);
    expect((await fetch(`${baseUrl}/api/public/pages/${token}`)).status).toBe(404);
  });
});
