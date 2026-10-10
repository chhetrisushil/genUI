import { createHash, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { Pool } from "pg";
import { type DomainTool, type RegionResolver, makeDomainTools, makeForecastTool } from "./tools";

// ── The in-process MCP server over genui_domain ──────────────────────────────
// Speaks the JSON-RPC subset McpClient uses (initialize / tools/list /
// tools/call), same as loom's db-observability example — but tools run live
// SQL against the seeded sales+inventory Postgres database.
//
// Two admin hooks power the demo storylines:
//  - addForecastTool(): a new backend capability appears → tool discovery
//  - driftSummaryTool(): sales.summary's OUTPUT fields are renamed (a backend
//    "deploy") → reshape scripts produce garbage → the drift-repair loop.

export interface DomainMcpServer {
  url: string;
  /** The bound socket address (for asserting the interface). */
  address: { address: string; port: number };
  calls: Map<string, number>;
  addForecastTool: () => boolean;
  driftSummaryTool: () => boolean;
  close: () => Promise<void>;
}

/** Header genUI's own McpClient sends; the server refuses any request without it. */
export const DOMAIN_MCP_SECRET_HEADER = "x-genui-mcp-secret";

/** Constant-time compare (hash both sides so length never leaks or throws). */
function secretMatches(given: string | string[] | undefined, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

export interface DomainMcpOptions {
  /** Shared secret every request must present in {@link DOMAIN_MCP_SECRET_HEADER}. */
  secret: string;
  /** Interface to bind. Default loopback: this server is internal-only and trusts `__user`. */
  host?: string;
}

export function startDomainMcpServer(
  pool: Pool,
  regions: RegionResolver,
  port: number,
  opts: DomainMcpOptions
): Promise<DomainMcpServer> {
  if (!opts.secret) throw new Error("startDomainMcpServer: a non-empty secret is required");
  const host = opts.host || "127.0.0.1"; // an empty host would bind every interface
  if (!["127.0.0.1", "::1", "localhost"].includes(host)) {
    // The secret is still enforced, but it travels as a replayable bearer header over plain HTTP,
    // and `__user` RBAC trusts an authenticated caller: anyone who can sniff it can read any user's data.
    console.warn(
      `[mcp] domain MCP server bound to non-loopback host ${JSON.stringify(host)}: use TLS or a private network`
    );
  }
  const tools = new Map<string, DomainTool>(makeDomainTools().map((t) => [t.name, t]));
  const calls = new Map<string, number>();
  let summaryDrifted = false;

  const MAX_MCP_BODY = 4 * 1024 * 1024; // JSON-RPC payloads are small; bound memory
  const server = http.createServer((req, res) => {
    // Authenticate BEFORE reading or running anything. RBAC in tools.ts trusts the
    // caller-supplied `args.__user`; that is only sound because the caller is
    // authenticated as genUI itself (which injects the executing viewer's id).
    if (!secretMatches(req.headers[DOMAIN_MCP_SECRET_HEADER], opts.secret)) {
      res.writeHead(401, { "content-type": "application/json", connection: "close" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "unauthorized" },
        })
      );
      return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    let tooBig = false;
    req.on("error", () => res.destroy());
    req.on("data", (c: Uint8Array) => {
      if (tooBig) return;
      size += c.length;
      if (size > MAX_MCP_BODY) {
        tooBig = true;
        res.writeHead(413, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "request too large" },
          })
        );
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooBig) return;
      void (async () => {
        let id: number | null = null;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as {
            method: string;
            id: number;
            params?: Record<string, unknown>;
          };
          id = body.id;
          let result: unknown;
          if (body.method === "initialize") {
            result = { protocolVersion: "2024-11-05", capabilities: { tools: {} } };
          } else if (body.method === "tools/list") {
            // rawOutputDoc rides the tool description so the layout composer
            // (and any MCP client) learns raw shapes without a side channel.
            result = {
              tools: [...tools.values()].map(
                ({ name, description, inputSchema, rawOutputDoc }) => ({
                  name,
                  description: `${description}\nRAW OUTPUT SAMPLE: ${rawOutputDoc}`,
                  inputSchema,
                })
              ),
            };
          } else if (body.method === "tools/call") {
            const name = body.params?.name as string;
            const tool = tools.get(name);
            if (!tool) throw new Error(`unknown tool "${name}"`);
            calls.set(name, (calls.get(name) ?? 0) + 1);
            const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
            let output = await tool.run(args, pool, regions);
            if (name === "sales.summary" && summaryDrifted) {
              // The simulated backend deploy: same data, renamed fields.
              const o = output as Record<string, unknown>;
              output = {
                revenue_minor_units: o.gross_cents,
                order_total: o.orders,
                avg_order_minor_units: o.aov_cents,
                pct_change_prev_period: o.delta_pct_vs_prev,
              };
            }
            result = { content: [{ type: "text", text: JSON.stringify(output) }] };
          } else {
            throw new Error(`unsupported method "${body.method}"`);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        } catch (err) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32000, message: String(err instanceof Error ? err.message : err) },
            })
          );
        }
      })();
    });
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    // Without this, a listen failure (e.g. EADDRINUSE) emits an unhandled
    // 'error' event that crashes the process. Fail the boot cleanly instead
    // (main() logs it and exits), mirroring the API server's handler.
    server.on("error", (err) => {
      console.error("[mcp] server error:", err);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    server.listen(port, host, () => {
      settled = true;
      const addr = server.address();
      const actualPort = addr !== null && typeof addr === "object" ? addr.port : port;
      resolve({
        address: {
          address: addr !== null && typeof addr === "object" ? addr.address : host,
          port: actualPort,
        },
        url: `http://${host.includes(":") ? `[${host}]` : host}:${actualPort}`,
        calls,
        addForecastTool: () => {
          if (tools.has("sales.forecast")) return false;
          const t = makeForecastTool();
          tools.set(t.name, t);
          return true;
        },
        driftSummaryTool: () => {
          if (summaryDrifted) return false;
          summaryDrifted = true;
          return true;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
