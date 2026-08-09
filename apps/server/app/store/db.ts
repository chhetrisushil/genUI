import * as path from "node:path";
import { Pool } from "pg";

// Load the repo-root .env (Node ≥21 ships process.loadEnvFile; values already
// present in the environment win).
try {
  process.loadEnvFile(path.resolve(__dirname, "../../../../.env"));
} catch {
  // no .env — rely on the ambient environment
}

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var ${name} (see .env.example)`);
  return v;
}

export const LOOM_DB_URL = env(
  "DATABASE_URL_LOOM",
  "postgres://genui:genui_dev_password@localhost:5432/genui_loom"
);
export const DOMAIN_DB_URL = env(
  "DATABASE_URL_DOMAIN",
  "postgres://genui:genui_dev_password@localhost:5432/genui_domain"
);

// Shared pool tuning: bound how long a query or a connection acquisition can
// block so a slow/stuck DB can't pile up requests or hang a flow forever.
const POOL_OPTS = {
  max: 12,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 15_000, // per-statement server-side cap
} as const;

/** App-state pool (schema "app" in genui_loom — alongside loom's event log). */
export const appDb = new Pool({ connectionString: LOOM_DB_URL, ...POOL_OPTS });

/** Demo-domain pool (genui_domain — what the MCP tools query). */
export const domainDb = new Pool({ connectionString: DOMAIN_DB_URL, ...POOL_OPTS });

// ── Why loom's stores are NOT handed one of our pools ────────────────────────
//
// `PgConfig = string | PoolConfig | Pool`, so in principle genUI could build one pool
// here and pass it to `postgresStorage` and `PostgresTimerStore`, collapsing two pools
// into one. It does not work across the `link:` boundary, and it fails SILENTLY.
//
// loom resolves `pg` from its own node_modules; genUI resolves a second, identical copy
// from its own (`pg@8.22.0` in both stores — verified: the two `Pool` constructors are
// not the same function object). loom's `toPool` dispatches on `config instanceof Pool`
// against ITS `Pool`, so a genUI-built pool fails that check, falls through to the
// PoolConfig branch, and is spread into `new Pool(ourPoolObject)`. The result is a pool
// whose connection parameters are objects — which surfaces far away as
// `ERR_INVALID_ARG_TYPE` inside pg's startup packet, not as an error at the boundary.
//
// loom ships `postgresPool()` for exactly this — it builds the pool with loom's OWN pg,
// which would satisfy the instanceof — but it is defined in `preset.ts` and never
// re-exported from the package index, so it cannot be imported. Until that export
// exists, passing a URL string and letting loom own its pools is the only safe wiring.
//
// Cost of doing it the safe way: loom opens 2 pools (storage + timers) instead of 1.
// The 2026-08-09 update already cut storage from 3 pools to 1, so this is 3 total
// against `max_connections=100`, not the 5 it used to be.

// An idle client dropped by the server emits 'error' on the pool; unhandled it
// would crash the process. Log and let the pool retire the client.
appDb.on("error", (err) => console.error("[db] appDb idle client error:", err.message));
domainDb.on("error", (err) => console.error("[db] domainDb idle client error:", err.message));

/** Close both pools (graceful shutdown). */
export async function closePools(): Promise<void> {
  await Promise.allSettled([appDb.end(), domainDb.end()]);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
