import type { GenerateResponse, PublicPageResponse, PublishResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintViewerToken } from "../app/http/viewerToken";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Per-viewer scoping (NFR3): when an application requires a viewer token, its
// published page hydrates under the EXTERNAL viewer's asserted regions — NOT the
// publisher's. alice (the publisher) can see all 4 regions; a viewer token scoped
// to EMEA must see only EMEA, proving the token — not the publish link — bounds
// the data. Setup uses the authed API; the public assertions use RAW fetch.

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let appId: string;
let token: string;
const SECRET = "embedding-app-shared-secret-000";

// Count the regions in the by-region bar chart's hydrated data (one bar per region).
async function regionCount(viewerToken?: string): Promise<number> {
  const page = (await (await fetch(`${baseUrl}/api/public/pages/${token}`)).json()) as {
    layout: PublicPageResponse["layout"];
  };
  const requests = page.layout.components
    .filter((c) => c.opaqueHandle)
    .map((c) => ({
      componentId: c.id,
      opaqueHandle: c.opaqueHandle as string,
      priority: c.priority ?? "P0",
    }));
  const res = await fetch(`${baseUrl}/api/public/pages/${token}/hydrate`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(viewerToken !== undefined && { "x-viewer-token": viewerToken }),
    },
    body: JSON.stringify({ requests }),
  });
  if (res.status !== 200) throw new Error(`hydrate ${res.status}`);
  const { results } = (await res.json()) as {
    results: { data?: { type?: string; bars?: unknown[] } }[];
  };
  const bars = results.find((r) => r.data?.type === "bars");
  return bars?.data?.bars?.length ?? 0;
}

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));

  appId = (
    await alice.json<{ id: string }>("POST", "/api/applications", {
      name: "Viewer-scoped App",
      slug: `viewer-${Date.now()}`,
    })
  ).id;
  // Turn on per-viewer auth with a shared secret the embedding app also holds.
  await alice.json("POST", `/api/applications/${appId}/viewer-auth`, {
    secret: SECRET,
    required: true,
  });

  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "viewer-gen",
  });
  await alice.json("PATCH", `/api/dashboards/${gen.dashboardId}/application`, {
    applicationId: appId,
  });
  const pub = await alice.json<PublishResponse>(
    "POST",
    `/api/dashboards/${gen.dashboardId}/publish`
  );
  token = pub.publicToken as string;
}, 60_000);

afterAll(async () => {
  await close?.();
});

describe("published page — per-viewer scoping (NFR3)", () => {
  it("advertises that a viewer token is required", async () => {
    const page = (await (
      await fetch(`${baseUrl}/api/public/pages/${token}`)
    ).json()) as PublicPageResponse;
    expect(page.requiresViewerToken).toBe(true);
  });

  it("rejects a hydrate with NO viewer token (401)", async () => {
    const res = await fetch(`${baseUrl}/api/public/pages/${token}/hydrate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ requests: [] }),
    });
    expect(res.status).toBe(401);
  });

  it("rejects a hydrate with an invalid viewer token (401)", async () => {
    const res = await fetch(`${baseUrl}/api/public/pages/${token}/hydrate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-viewer-token": "garbage.sig" },
      body: JSON.stringify({ requests: [] }),
    });
    expect(res.status).toBe(401);
  });

  it("scopes data to the token's regions — a viewer sees LESS than the publisher", async () => {
    const emea = mintViewerToken(SECRET, { sub: "ext-user-1", regions: ["EMEA"], aud: appId });
    const all = mintViewerToken(SECRET, {
      sub: "ext-user-2",
      regions: ["NA", "EMEA", "APAC", "LATAM"],
      aud: appId,
    });
    // The EMEA viewer sees exactly one region; the all-regions viewer sees more.
    expect(await regionCount(emea)).toBe(1);
    expect(await regionCount(all)).toBeGreaterThan(1);
  });

  it("rejects a token minted for a DIFFERENT application (aud mismatch → 401)", async () => {
    const wrong = mintViewerToken(SECRET, { sub: "u", regions: ["EMEA"], aud: "app_other" });
    const res = await fetch(`${baseUrl}/api/public/pages/${token}/hydrate`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-viewer-token": wrong },
      body: JSON.stringify({ requests: [] }),
    });
    expect(res.status).toBe(401);
  });

  it("never leaks the signing secret on the owner's application read", async () => {
    const app = (await alice.json("GET", `/api/applications/${appId}`)) as Record<string, unknown>;
    expect(app.viewerAuthRequired).toBe(true);
    expect(JSON.stringify(app)).not.toContain(SECRET);
  });
});
