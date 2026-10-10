import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DOMAIN_MCP_SECRET_HEADER,
  type DomainMcpServer,
  startDomainMcpServer,
} from "../app/domain/mcpServer";
import type { RegionResolver } from "../app/domain/tools";
import { seedDomainDb } from "./db";

// Contract test for the domain MCP server's JSON-RPC surface (the wire the loom
// McpClient speaks): initialize / tools/list / tools/call, the error envelope, and
// the 4MB body bound. Boots the real server in-process on an OS-assigned port
// against the seeded domain DB.

const ALL_REGIONS: RegionResolver = async () => ["NA", "EMEA", "APAC", "LATAM"];

const SECRET = "contract-test-secret";
let pool: Pool;
let mcp: DomainMcpServer;

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC result varies per method; tests assert on it dynamically.
type RpcBody = any;
async function rpc(
  method: string,
  params?: Record<string, unknown>
): Promise<{ status: number; body: RpcBody }> {
  const res = await fetch(mcp.url, {
    method: "POST",
    headers: { "content-type": "application/json", [DOMAIN_MCP_SECRET_HEADER]: SECRET },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  pool = await seedDomainDb();
  mcp = await startDomainMcpServer(pool, ALL_REGIONS, 0, { secret: SECRET }); // port 0 → OS-assigned
});

afterAll(async () => {
  await mcp?.close();
  await pool?.end();
});

describe("MCP JSON-RPC contract", () => {
  it("initialize returns the protocol handshake", async () => {
    const { body } = await rpc("initialize");
    expect(body.jsonrpc).toBe("2.0");
    expect(body.result.protocolVersion).toBe("2024-11-05");
    expect(body.result.capabilities).toHaveProperty("tools");
  });

  it("tools/list advertises the domain tools with raw-output docs", async () => {
    const { body } = await rpc("tools/list");
    const names = body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(["sales.summary", "sales.revenue_by_region"]));
    const summary = body.result.tools.find((t: { name: string }) => t.name === "sales.summary");
    expect(summary.description).toMatch(/RAW OUTPUT SAMPLE/);
    expect(summary.inputSchema).toBeDefined();
  });

  it("tools/call runs a tool and wraps the JSON result in MCP content", async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const { body } = await rpc("tools/call", {
      name: "sales.summary",
      arguments: { from, to },
    });
    expect(body.error).toBeUndefined();
    const payload = JSON.parse(body.result.content[0].text);
    expect(payload.gross_cents).toBeGreaterThan(0);
  });

  it("returns a JSON-RPC error envelope for an unknown tool (no crash)", async () => {
    const { status, body } = await rpc("tools/call", { name: "does.not.exist", arguments: {} });
    expect(status).toBe(200); // JSON-RPC errors ride a 200
    expect(body.result).toBeUndefined();
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toMatch(/unknown tool/);
  });

  it("rejects an over-sized body (bounded memory)", async () => {
    // The server 413s and destroys the request mid-upload, so a slow client may
    // instead see the connection reset before the response lands — both are valid
    // "rejected" outcomes; what matters is the body is not accepted.
    try {
      const res = await fetch(mcp.url, {
        method: "POST",
        // Authenticated: the shared-secret gate runs before the body bound, so without the header this 401s.
        headers: { "content-type": "application/json", [DOMAIN_MCP_SECRET_HEADER]: SECRET },
        body: "x".repeat(5 * 1024 * 1024), // > 4MB
      });
      expect(res.status).toBe(413);
    } catch (err) {
      expect(String(err)).toMatch(/fetch failed|terminated|reset|ECONNRESET/i);
    }
  });
});
