import type { GenerateResponse, PublicLayoutSchema, RefineResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// Localization over the REAL HTTP surface.
//
// The bug this exists for: localizing the READ paths is not enough. A generate, a
// refine, a remap and a layout patch all RETURN the artifact they just produced and
// the client renders from that response, so each one is its own chance to forget.
// These walk the content-bearing endpoints and assert every one of them honours the
// request's locale — so a NEW endpoint that returns a layout and forgets is caught
// here rather than by someone looking at an English dashboard.
//
// `de` has no catalogue file (see server.ts), so this goes through the machine tier;
// under GENUI_LLM_OFFLINE the provider tags each string `[de] …`.

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;

/** The same client, but asking for German. */
function inGerman(token: string): ApiClient {
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "accept-language": "de",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const client = call as ApiClient;
  client.json = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await call(method, path, body);
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
  return client;
}

let de: ApiClient;
let token: string;

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  token = await login(baseUrl, "alice");
  alice = apiClient(baseUrl, token);
  de = inGerman(token);
}, 60_000);

afterAll(async () => {
  await close?.();
});

/** Every title in a layout — the text a viewer actually reads. */
const titles = (layout: PublicLayoutSchema): string[] => [
  layout.title,
  ...layout.components.map((c) => c.title ?? ""),
];

const allLocalized = (values: string[]): boolean =>
  values.filter((v) => v !== "").every((v) => v.startsWith("[de] "));

describe("a locale reaches every response that carries generated content", () => {
  let dashboardId: string;

  it("POST /api/generate — the client renders from THIS, not from a re-read", async () => {
    const res = await de.json<GenerateResponse & { data?: Record<string, unknown> }>(
      "POST",
      "/api/generate",
      { prompt: "sales and inventory overview", requestId: `i18n-${Date.now()}` }
    );
    dashboardId = res.dashboardId;

    expect(allLocalized(titles(res.layout))).toBe(true);
    // The agent's own words land in the chat panel next to the dashboard.
    expect(res.agentSummary).toMatch(/^\[de] /);
  });

  it("GET /api/dashboards/:id", async () => {
    const res = await de.json<{ layout: PublicLayoutSchema }>(
      "GET",
      `/api/dashboards/${dashboardId}`
    );
    expect(allLocalized(titles(res.layout))).toBe(true);
  });

  it("POST /api/hydrate — the measure names behind the labels and headers", async () => {
    const { layout } = await alice.json<{ layout: PublicLayoutSchema }>(
      "GET",
      `/api/dashboards/${dashboardId}`
    );
    const requests = layout.components
      .filter((c) => c.opaqueHandle !== undefined)
      .map((c) => ({ componentId: c.id, opaqueHandle: c.opaqueHandle!, priority: "P0" as const }));

    const res = await de.json<{ results: { data?: Record<string, unknown> }[] }>(
      "POST",
      "/api/hydrate",
      { dashboardId, blueprintId: dashboardId, batchId: "b", requests }
    );
    const table = res.results.map((r) => r.data).find((d) => d?.type === "table") as
      | { columns: string[] }
      | undefined;
    expect(table?.columns.every((c) => c.startsWith("[de] "))).toBe(true);
  });

  it("POST /api/dashboards/:id/refine", async () => {
    const res = await de.json<RefineResponse>("POST", `/api/dashboards/${dashboardId}/refine`, {
      prompt: "focus on EMEA",
      requestId: `i18n-refine-${Date.now()}`,
    });
    expect(allLocalized(titles(res.layout))).toBe(true);
    expect(res.agentSummary).toMatch(/^\[de] /);
  });

  it("GET /api/dashboards/:id/checkpoints — the history drawer", async () => {
    const res = await de.json<{ checkpoints: { layout: PublicLayoutSchema }[] }>(
      "GET",
      `/api/dashboards/${dashboardId}/checkpoints`
    );
    expect(res.checkpoints.length).toBeGreaterThan(0);
    for (const c of res.checkpoints) expect(c.layout.title).toMatch(/^\[de] /);
  });

  it("PATCH /api/dashboards/:id/layout", async () => {
    const { layout } = await alice.json<{ layout: PublicLayoutSchema }>(
      "GET",
      `/api/dashboards/${dashboardId}`
    );
    const res = await de.json<{ layout: PublicLayoutSchema }>(
      "PATCH",
      `/api/dashboards/${dashboardId}/layout`,
      { ops: [{ op: "move", componentId: layout.components[0].id, position: { x: 0, y: 0 } }] }
    );
    expect(allLocalized(titles(res.layout))).toBe(true);
  });

  it("leaves English alone when nothing asks for another language", async () => {
    const res = await alice.json<{ layout: PublicLayoutSchema }>(
      "GET",
      `/api/dashboards/${dashboardId}`
    );
    expect(titles(res.layout).some((t) => t.startsWith("[de] "))).toBe(false);
  });
});
