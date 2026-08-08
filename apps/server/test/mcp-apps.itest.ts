import type { GenerateResponse, PublishResponse } from "@genui/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, MCP_APPS_TOKEN, apiClient, login, startTestServer } from "./server";

// genUI served over MCP Apps: the contract a real host (Claude, VS Code, Goose)
// depends on — the extension declaration, the pinned ui:// resource, the tool
// metadata that links them, and a rendered payload that carries data and nothing
// else. Drives the server the way a host does: raw JSON-RPC over HTTP.

let mcpUrl: string;
let close: () => Promise<void>;
let alice: ApiClient;
let publicToken: string;
let dashboardId: string;

let seq = 0;
async function rpc(
  method: string,
  params: unknown = {},
  opts: { path?: string; token?: string | null } = {}
): Promise<{ status: number; result?: any; error?: any }> {
  const token = opts.token === undefined ? MCP_APPS_TOKEN : opts.token;
  const res = await fetch(`${mcpUrl}${opts.path ?? ""}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token !== null && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, params }),
  });
  if (!res.ok) return { status: res.status };
  const body = (await res.json()) as { result?: unknown; error?: unknown };
  return { status: res.status, result: body.result, error: body.error };
}

const callTool = (name: string, args: unknown, path?: string) =>
  rpc("tools/call", { name, arguments: args }, { ...(path !== undefined && { path }) });

beforeAll(async () => {
  const server = await startTestServer();
  mcpUrl = server.mcpAppsUrl;
  close = server.close;
  alice = apiClient(server.baseUrl, await login(server.baseUrl, "alice"));

  // Author + publish a dashboard the offline way; publishing is what makes it
  // servable at all, so the fixture IS the access decision under test.
  const gen = await alice.json<GenerateResponse>("POST", "/api/generate", {
    prompt: "sales overview",
    requestId: "mcp-apps-gen",
  });
  dashboardId = gen.dashboardId;
  const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${dashboardId}/publish`);
  publicToken = pub.publicToken as string;
  expect(publicToken).toBeTruthy();
}, 90_000);

afterAll(async () => {
  await close?.();
});

describe("MCP handshake", () => {
  it("refuses an unauthenticated caller", async () => {
    expect((await rpc("initialize", {}, { token: null })).status).toBe(401);
  });

  it("declares the MCP Apps UI extension", async () => {
    const { result } = await rpc("initialize", { protocolVersion: "2026-01-26" });
    expect(result.serverInfo.name).toBe("genui");
    expect(result.capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes).toContain(
      "text/html;profile=mcp-app"
    );
  });
});

// What a REMOTE host does before it will talk to the server at all: probe for
// OAuth, then connect. Both have to work over a URL alone, because a hosted
// connector (claude.ai) offers a URL and OAuth and nothing in between.
describe("remote connector reachability", () => {
  it("answers OAuth discovery with 404, so a host connects unauthenticated", async () => {
    for (const probe of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
    ]) {
      const res = await fetch(`${mcpUrl}${probe}`);
      // 405 would say "wrong method", 401 "authenticate somehow" — neither lets
      // a client conclude there is no OAuth here.
      expect(res.status, probe).toBe(404);
    }
  });

  it("accepts the token in the URL path when a host cannot send a header", async () => {
    const res = await fetch(`${mcpUrl}/t/${MCP_APPS_TOKEN}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name)).toContain("genui_open_dashboard");
  });

  it("still refuses a wrong token in the path", async () => {
    const res = await fetch(`${mcpUrl}/t/not-the-token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it("keeps the app channel distinct underneath a path token", async () => {
    const res = await fetch(`${mcpUrl}/t/${MCP_APPS_TOKEN}/app`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain("genui_dashboard_data");
    expect(names).not.toContain("genui_generate_dashboard");
  });
});

describe("the ui:// resource", () => {
  it("is listed and readable as an MCP App", async () => {
    const listed = (await rpc("resources/list")).result.resources;
    expect(listed.map((r: { uri: string }) => r.uri)).toContain("ui://genui/dashboard-host");

    const { result } = await rpc("resources/read", { uri: "ui://genui/dashboard-host" });
    const contents = result.contents[0];
    expect(contents.mimeType).toBe("text/html;profile=mcp-app");
    expect(contents.text).toContain("ui/initialize");
    // Self-contained: a host applying `default-src 'none'` must still render it.
    expect(contents.text).not.toMatch(/<(script|link|img)[^>]+(src|href)=["']https?:/);
  });
});

describe("tool surface", () => {
  it("links the render tools to the template, and hides app-only tools from the model", async () => {
    const tools = (await rpc("tools/list")).result.tools as {
      name: string;
      _meta?: { ui?: { resourceUri: string; visibility?: string[] }; "ui/resourceUri"?: string };
    }[];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      "genui_dashboard_data",
      "genui_generate_dashboard",
      "genui_list_dashboards",
      "genui_open_dashboard",
    ]);
    expect(byName.genui_open_dashboard._meta?.ui?.resourceUri).toBe("ui://genui/dashboard-host");
    // Both forms go on the wire: the reference SDK emits the deprecated flat key
    // alongside the nested block, and a host reading only that one renders
    // nothing for a server that omits it.
    expect(byName.genui_open_dashboard._meta?.["ui/resourceUri"]).toBe("ui://genui/dashboard-host");
    expect(byName.genui_list_dashboards._meta?.ui).toBeUndefined();
  });

  it("offers the app channel only the tools a rendered view may call", async () => {
    const tools = (await rpc("tools/list", {}, { path: "/app" })).result.tools as {
      name: string;
    }[];
    const names = tools.map((t) => t.name);
    expect(names).toContain("genui_dashboard_data");
    // Generating a dashboard is journaled — a View must not spend the flow's authority.
    expect(names).not.toContain("genui_generate_dashboard");
  });

  it("denies an app-originated call to a journaled tool", async () => {
    const { result, error } = await callTool("genui_generate_dashboard", { prompt: "x" }, "/app");
    expect(result?.isError ?? error !== undefined).toBe(true);
  });
});

describe("opening a published dashboard", () => {
  it("renders live data and describes it for the model", async () => {
    const { result } = await callTool("genui_open_dashboard", { token: publicToken });
    expect(result.isError).toBeUndefined();

    const payload = result.structuredContent;
    expect(payload.kind).toBe("genui.dashboard");
    expect(payload.token).toBe(publicToken);
    expect(payload.source).toBe("studio");
    expect(payload.widgets.length).toBeGreaterThan(0);
    expect(payload.widgets.every((w: { span: number }) => w.span >= 1 && w.span <= 12)).toBe(true);
    // The iframe is invisible to the model, so the text block must stand alone.
    expect(result.content[0].text).toContain(payload.title);
  });

  it("carries no data source across the boundary (§9)", async () => {
    const { result } = await callTool("genui_open_dashboard", { token: publicToken });
    const serialized = JSON.stringify(result.structuredContent);
    expect(serialized).not.toMatch(/OPQ_|opaqueHandle|executionGraph|toolName|reshap|scriptRef/i);
  });

  it("refuses a token that grants nothing, without saying whether it exists", async () => {
    const { result } = await callTool("genui_open_dashboard", { token: "not-a-token" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/no published dashboard/);
  });

  it("stops serving a dashboard the moment it is unpublished", async () => {
    await alice.json("POST", `/api/dashboards/${dashboardId}/unpublish`);
    const { result } = await callTool("genui_open_dashboard", { token: publicToken });
    expect(result.isError).toBe(true);

    // …and is servable again once republished (the token is stable across both).
    const pub = await alice.json<PublishResponse>("POST", `/api/dashboards/${dashboardId}/publish`);
    expect(pub.publicToken).toBe(publicToken);
    expect(
      (await callTool("genui_open_dashboard", { token: publicToken })).result.isError
    ).toBeUndefined();
  });
});

describe("listing", () => {
  it("offers the configured principal's published dashboards", async () => {
    const { result } = await callTool("genui_list_dashboards", {});
    const dashboards = result.structuredContent.dashboards as { token: string }[];
    expect(dashboards.some((d) => d.token === publicToken)).toBe(true);
  });
});

describe("the view's refresh path", () => {
  it("re-reads the same payload from the app channel", async () => {
    const { result } = await callTool("genui_dashboard_data", { token: publicToken }, "/app");
    expect(result.structuredContent.kind).toBe("genui.dashboard");
    expect(result.structuredContent.token).toBe(publicToken);
  });
});
