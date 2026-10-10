import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DOMAIN_MCP_SECRET_HEADER, type DomainMcpServer, startDomainMcpServer } from "./mcpServer";

// The domain MCP server trusts the caller-supplied `__user` for RBAC, so it must be
// reachable only by genUI itself: loopback bind + a shared secret, checked before
// anything is parsed or run.

const SECRET = "unit-test-domain-mcp-secret";
let mcp: DomainMcpServer;
let queries = 0;
const pool = {
  query: async () => {
    queries += 1;
    return { rows: [] };
  },
} as unknown as Pool;

const call = (headers: Record<string, string>) =>
  fetch(mcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "sales.summary", arguments: { __user: "alice" } },
    }),
  });

beforeAll(async () => {
  mcp = await startDomainMcpServer(pool, async () => ["NA"], 0, { secret: SECRET });
});
afterAll(async () => {
  await mcp.close();
});

describe("domain MCP server authentication", () => {
  // Deltas, not absolutes: each test stands on its own whatever ran before it.
  const snapshot = () => ({ calls: mcp.calls.get("sales.summary") ?? 0, queries });

  it("refuses a request with no secret (401) and runs nothing", async () => {
    const before = snapshot();
    const res = await call({});
    expect(res.status).toBe(401);
    expect(snapshot()).toEqual(before);
  });

  it("gates every method and malformed bodies BEFORE parsing (GET, junk JSON)", async () => {
    const before = snapshot();
    const get = await fetch(mcp.url, { method: "GET" });
    expect(get.status).toBe(401);
    const junk = await fetch(mcp.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    expect(junk.status).toBe(401); // a parse error would be a 400/JSON-RPC error: the gate came first
    expect(snapshot()).toEqual(before);
  });

  it("refuses a wrong secret (401), including a same-length one, and runs nothing", async () => {
    const before = snapshot();
    for (const bad of ["nope", "x".repeat(SECRET.length)]) {
      const res = await call({ [DOMAIN_MCP_SECRET_HEADER]: bad });
      expect(res.status).toBe(401);
    }
    expect(snapshot()).toEqual(before);
  });

  it("runs tools/call with the correct secret", async () => {
    const before = snapshot();
    const res = await call({ [DOMAIN_MCP_SECRET_HEADER]: SECRET });
    expect(res.status).toBe(200);
    expect(snapshot().calls).toBe(before.calls + 1);
  });

  it("listens on 127.0.0.1 only", () => {
    expect(mcp.address.address).toBe("127.0.0.1");
    expect(new URL(mcp.url).hostname).toBe("127.0.0.1");
  });

  it("an empty host falls back to loopback, never every interface", async () => {
    const s = await startDomainMcpServer(pool, async () => ["NA"], 0, { secret: SECRET, host: "" });
    try {
      expect(s.address.address).toBe("127.0.0.1");
    } finally {
      await s.close();
    }
  });

  it("refuses to start without a secret", () => {
    expect(() => startDomainMcpServer(pool, async () => [], 0, { secret: "" })).toThrow(/secret/);
  });
});
