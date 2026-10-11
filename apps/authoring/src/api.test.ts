import { i18n } from "@genui/i18n/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthoringClient } from "./api.js";

let calls: {
  url: string;
  init: { method?: string; body?: string; headers: Record<string, string> };
}[];
let reply: { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  reply = { status: 200, body: {} };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: never) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    })
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  i18n.activate("en", {});
});

describe("AuthoringClient", () => {
  it("sends the bearer token and the active language on every call", async () => {
    reply = { status: 200, body: { token: "tok", user: { id: "alice" } } };
    const c = new AuthoringClient();
    await c.login("alice");
    reply = { status: 200, body: { blueprints: [] } };
    await c.listBlueprints();
    expect(calls[1]?.init.headers).toMatchObject({
      authorization: "Bearer tok",
      "accept-language": "en",
    });
  });

  it("preview names the version and the locale; the head is the default", async () => {
    const c = new AuthoringClient();
    await c.preview("bp_1");
    await c.preview("bp_1", "sha256:abc");
    expect(calls[0]?.url).toBe("/api/authoring/blueprints/bp_1/preview?locale=en");
    expect(calls[1]?.url).toBe(
      "/api/authoring/blueprints/bp_1/preview?locale=en&version=sha256%3Aabc"
    );
  });

  it("a refused op (422 with ok:false) comes back as a result; every other failure throws the server's message", async () => {
    const c = new AuthoringClient();
    reply = { status: 422, body: { ok: false, code: "op-not-allowed", error: "nope" } };
    await expect(c.applyOp("bp_1", { type: "removeNode", nodeId: "x" })).resolves.toMatchObject({
      ok: false,
      error: "nope",
    });
    reply = { status: 404, body: { error: "blueprint not found" } };
    await expect(c.graph("bp_x")).rejects.toThrow("blueprint not found");
    reply = { status: 503, body: { error: "authoring data not migrated" } };
    await expect(c.listBlueprints()).rejects.toThrow("authoring data not migrated");
  });

  it("an op carries expectedHead only when one is known", async () => {
    const c = new AuthoringClient();
    await c.applyOp("bp_1", { type: "removeNode", nodeId: "x" });
    await c.applyOp("bp_1", { type: "removeNode", nodeId: "x" }, "sha256:h");
    expect(JSON.parse(calls[0]?.init.body ?? "{}")).toEqual({
      op: { type: "removeNode", nodeId: "x" },
    });
    expect(JSON.parse(calls[1]?.init.body ?? "{}").expectedHead).toBe("sha256:h");
  });
});
