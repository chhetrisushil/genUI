import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import * as path from "node:path";
import { flattenWidgets, handleOf } from "../app/experience/blueprintWidgets";
import { TEST_DOMAIN_URL, TEST_LOOM_URL, migrateLoomDb, seedDomainDb } from "./db";

// ── Booted-server harness (HTTP/API integration tests) ───────────────────────
// Boots the REAL server as a subprocess against the test DBs, in offline mode
// (GENUI_LLM_OFFLINE=1 → deterministic OfflineLlmProvider) on non-default ports.
// A subprocess (not in-process) avoids the store/db module-singleton env-ordering
// problem and gives clean SIGTERM shutdown (main.ts drains SSE + closes pools).
// The DBs are migrated + seeded first — main.ts sanity-checks app.users + orders
// and exits if they're missing.

const SERVER_DIR = path.resolve(__dirname, "..");
const TSX_BIN = path.join(SERVER_DIR, "node_modules/.bin/tsx");
const HTTP_PORT = Number(process.env.TEST_HTTP_PORT ?? 18787);
const MCP_PORT = Number(process.env.TEST_MCP_PORT ?? 18788);
const MCP_APPS_PORT = Number(process.env.TEST_MCP_APPS_PORT ?? 18789);
/** The bearer token the harness configures on the MCP Apps server. */
export const MCP_APPS_TOKEN = "test-mcp-apps-token";

export interface TestServer {
  baseUrl: string;
  /** The outbound MCP Apps server (genUI served to MCP hosts). */
  mcpAppsUrl: string;
  /** Recent server stdout/stderr — surfaced in failures for debugging. */
  logs: () => string;
  close: () => Promise<void>;
}

async function waitForHealth(baseUrl: string, timeoutMs: number, log: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`server did not become healthy in ${timeoutMs}ms\n--- server logs ---\n${log()}`);
}

/** Boot a server subprocess against the seeded test DBs and wait until healthy.
 * Offline (deterministic) by default; pass `{ offline: false }` to run the REAL
 * model (loads GEMINI_API_KEY from the repo .env) — used only by the opt-in
 * live-LLM verification, never the hermetic suite. */
export async function startTestServer(
  opts: {
    offline?: boolean;
    localesDir?: string;
    /** Boot against THIS loom database (a scratch one the caller built) instead of the shared test DB; it is not migrated here. */
    loomUrl?: string;
    /** Ports for a second server beside the shared-DB one (default: the suite's). */
    ports?: { http: number; mcp: number; mcpApps: number };
    /** Extra environment for the server process (e.g. `GENUI_AUTH_MODE=password`). */
    env?: Record<string, string>;
  } = {}
): Promise<TestServer> {
  // Prepare schema + seed + users before boot (main.ts exits without them).
  const loomUrl = opts.loomUrl ?? TEST_LOOM_URL;
  const [loom, domain] = await Promise.all([
    opts.loomUrl === undefined ? migrateLoomDb() : Promise.resolve(undefined),
    seedDomainDb(),
  ]);
  await Promise.all([loom?.end(), domain.end()]);
  const HTTP = opts.ports?.http ?? HTTP_PORT;
  const MCP = opts.ports?.mcp ?? MCP_PORT;
  const MCP_APPS = opts.ports?.mcpApps ?? MCP_APPS_PORT;

  const child: ChildProcess = spawn(TSX_BIN, ["app/main.ts"], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      // Omit the offline flag for a live run so .env's key drives real Gemini.
      ...(opts.offline === false ? {} : { GENUI_LLM_OFFLINE: "1" }),
      DATABASE_URL_LOOM: loomUrl,
      DATABASE_URL_DOMAIN: TEST_DOMAIN_URL,
      GENUI_HTTP_PORT: String(HTTP),
      GENUI_MCP_PORT: String(MCP),
      // The outbound MCP Apps server, on its own port so a dev server on the
      // default 8789 doesn't collide with the suite.
      GENUI_MCP_APPS_PORT: String(MCP_APPS),
      GENUI_MCP_APPS_PRINCIPAL: "alice",
      GENUI_MCP_APPS_TOKEN: MCP_APPS_TOKEN,
      GENUI_AUTH_SECRET: "test-secret",
      GENUI_ADMIN_USERS: "alice",
      // Point the server at a fixture catalogue when a suite supplies one, so a
      // localization test never depends on — or writes into — the repo's locales/.
      ...(opts.localesDir !== undefined && { GENUI_LOCALES_DIR: opts.localesDir }),
      ...opts.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let buf = "";
  const capture = (d: Buffer) => {
    buf = (buf + d.toString()).slice(-8000);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  const logs = () => buf;

  const baseUrl = `http://localhost:${HTTP}`;
  const exited = new Promise<never>((_, reject) =>
    child.once("exit", (code) => reject(new Error(`server exited early (code ${code})\n${logs()}`)))
  );
  await Promise.race([waitForHealth(baseUrl, 30_000, logs), exited]);

  const close = async (): Promise<void> => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([once(child, "exit"), new Promise((r) => setTimeout(r, 5000))]);
    }
  };
  return { baseUrl, mcpAppsUrl: `http://localhost:${MCP_APPS}`, logs, close };
}

// ── HTTP client helpers ──────────────────────────────────────────────────────

/** Log in (open auth: any known userId, no password) and return the bearer token. */
export async function login(baseUrl: string, userId: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId }),
  });
  if (!res.ok) throw new Error(`login(${userId}) failed: ${res.status}`);
  return ((await res.json()) as { token: string }).token;
}

export interface ApiClient {
  (method: string, path: string, body?: unknown): Promise<Response>;
  json<T>(method: string, path: string, body?: unknown): Promise<T>;
}

/** A bearer-authenticated fetch bound to a base URL + token. */
export function apiClient(baseUrl: string, token: string): ApiClient {
  const call = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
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

/**
 * The hydrate requests a client builds from the Blueprint it was served: one per bound widget,
 * keyed by the handle its binding reads (`values.<handle>`). The server's wire has no priority,
 * so every request is P0.
 */
export function hydrateRequestsOf(
  blueprint: Parameters<typeof flattenWidgets>[0]
): { componentId: string; opaqueHandle: string; priority: "P0" }[] {
  return flattenWidgets(blueprint).flatMap(({ widget }) => {
    const handle = handleOf(widget);
    return handle === undefined
      ? []
      : [{ componentId: widget.id, opaqueHandle: handle, priority: "P0" as const }];
  });
}
