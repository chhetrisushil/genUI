import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ApiClient, apiClient, login, startTestServer } from "./server";

// The operator kill switch over HTTP against the REAL server and the real app.kill_switch table:
// authz (the admin check is the only thing standing between any signed-in user and "stop everything"),
// validation, and the stop -> list -> resume round trip. Every test that stops something lifts it again.

let baseUrl: string;
let close: () => Promise<void>;
let alice: ApiClient; // GENUI_ADMIN_USERS defaults to alice
let bob: ApiClient;

beforeAll(async () => {
  const server = await startTestServer();
  baseUrl = server.baseUrl;
  close = server.close;
  alice = apiClient(baseUrl, await login(baseUrl, "alice"));
  bob = apiClient(baseUrl, await login(baseUrl, "bob"));
}, 60_000);

afterAll(async () => {
  // Never leave a stop behind for another suite.
  await alice?.("POST", "/api/admin/kill-switch/resume", { scope: "system" });
  await alice?.("POST", "/api/admin/kill-switch/resume", {
    scope: "workflow",
    key: "run-workflow",
  });
  await close?.();
});

const routes: Array<[string, string, unknown]> = [
  ["GET", "/api/admin/kill-switch", undefined],
  ["POST", "/api/admin/kill-switch/stop", { scope: "workflow", key: "run-workflow" }],
  ["POST", "/api/admin/kill-switch/resume", { scope: "workflow", key: "run-workflow" }],
];

describe("kill switch routes — authorization", () => {
  it.each(routes)("%s %s: unauthenticated is 401", async (method, path, body) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(res.status).toBe(401);
  });

  it.each(routes)(
    "%s %s: a signed-in non-admin is 403 and changes nothing",
    async (method, path, body) => {
      const res = await bob(method, path, body);
      expect(res.status).toBe(403);
      const list = await alice.json<{ stopped: unknown[] }>("GET", "/api/admin/kill-switch");
      expect(list.stopped).toEqual([]);
    }
  );
});

describe("kill switch routes — validation", () => {
  const stop = (body: unknown) => alice("POST", "/api/admin/kill-switch/stop", body);

  it("refuses a tenant stop: genUI principals carry no tenant, so it would never match", async () => {
    const res = await stop({ scope: "tenant", key: "acme" });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/tenant/);
  });

  it("refuses an unknown scope, an unknown flow id, and a missing key", async () => {
    expect((await stop({ scope: "galaxy" })).status).toBe(400);
    expect((await stop({ scope: "workflow" })).status).toBe(400);
    const res = await stop({ scope: "workflow", key: "run-workfow" });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { knownFlows: string[] }).knownFlows).toContain("run-workflow");
    const list = await alice.json<{ stopped: unknown[] }>("GET", "/api/admin/kill-switch");
    expect(list.stopped).toEqual([]);
  });
});

describe("kill switch routes — round trip on the real table", () => {
  it("stop -> listed with who and why -> resume lifts it (and is idempotent)", async () => {
    const stopped = await alice.json<{
      ok: boolean;
      flag: { scope: string; key: string; setBy: string };
    }>("POST", "/api/admin/kill-switch/stop", {
      scope: "workflow",
      key: "run-workflow",
      reason: "itest",
    });
    expect(stopped.flag).toMatchObject({ scope: "workflow", key: "run-workflow", setBy: "alice" });

    const list = await alice.json<{ stopped: Array<{ key: string; reason: string }> }>(
      "GET",
      "/api/admin/kill-switch"
    );
    expect(list.stopped).toMatchObject([{ key: "run-workflow", reason: "itest" }]);

    const lifted = await alice.json<{ lifted: boolean }>("POST", "/api/admin/kill-switch/resume", {
      scope: "workflow",
      key: "run-workflow",
    });
    expect(lifted.lifted).toBe(true);
    const again = await alice.json<{ lifted: boolean }>("POST", "/api/admin/kill-switch/resume", {
      scope: "workflow",
      key: "run-workflow",
    });
    expect(again.lifted).toBe(false);
  });
});
