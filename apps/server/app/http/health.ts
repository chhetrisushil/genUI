import { appDb, domainDb } from "../store/db";
import { mcpClient } from "../wiring";

// Unauthenticated readiness probe. Verifies the two Postgres pools (loom+app and
// domain) and MCP tool-list reachability — the three hard dependencies a booted
// server needs to serve real traffic. Consumed by the synthetic prober, e2e/CI
// "wait-for-ready", and load-balancer health checks. No auth so it works before a
// token exists and from infra that has no credentials.

export interface HealthReport {
  status: "ok" | "degraded";
  db: "ok" | "down";
  domainDb: "ok" | "down";
  mcp: "ok" | "down";
}

async function probe(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch {
    return false;
  }
}

/** Run all readiness probes concurrently and fold into a report. `status` is "ok"
 * only when every dependency answers; otherwise "degraded" (caller returns 503). */
export async function healthCheck(): Promise<HealthReport> {
  const [db, domain, mcp] = await Promise.all([
    probe(() => appDb.query("SELECT 1")),
    probe(() => domainDb.query("SELECT 1")),
    probe(() => mcpClient.listTools({ anyToolName: true })),
  ]);
  return {
    status: db && domain && mcp ? "ok" : "degraded",
    db: db ? "ok" : "down",
    domainDb: domain ? "ok" : "down",
    mcp: mcp ? "ok" : "down",
  };
}
