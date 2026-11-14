import * as path from "node:path";
import { postgresPool } from "@loomwork/plugin-postgres";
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

/**
 * The single pool every loom store runs on — event log, snapshots, branch registry,
 * and the durable timer store.
 *
 * It MUST come from loom's own `postgresPool`, not from `new Pool(...)` here. loom's
 * `toPool` dispatches on `config instanceof Pool` against the `pg` IT resolved. When
 * loom was linked from a sibling checkout, genUI resolved a second, identical copy
 * (`pg@8.22.0` in both stores, two different `Pool` constructors), and a pool built here
 * failed that check. Installed from npm, pnpm currently dedupes both to one `pg`, but
 * nothing guarantees it: a diverging `pg` range on either side brings the second copy back. Loom now refuses such a pool with an explanatory error; before that fix it
 * fell through to the PoolConfig branch and was spread into `new Pool(ourPoolObject)`,
 * surfacing far away as `ERR_INVALID_ARG_TYPE` inside pg's startup packet.
 *
 * `postgresPool` builds it with loom's `pg`, so the instanceof holds and every store
 * BORROWS this one pool instead of opening its own. Borrowed means loom never ends it:
 * the lifetime is ours, and `closePools` is the single place it closes.
 *
 * The point is the TUNING, not the connection count — measured, both wirings settle to
 * the same idle count, because pg releases idle connections either way. What changes is
 * what those connections run under. A pool loom builds from a bare URL takes pg's
 * defaults, and `SHOW statement_timeout` on it returns `0`: no limit. So the event log,
 * the snapshot store and the 2s timer poll had NO statement cap while every app query
 * was held to 15s — a stuck query on the event log could hang indefinitely. Borrowing
 * this pool puts them under the same ceiling (verified: `15s`).
 *
 * Secondary: the worst-case connection budget drops from 12 + 10 + 10 (app + loom's two
 * pg-default pools) to 12 + 12, against `max_connections = 100`.
 */
export const loomDb = postgresPool({ connectionString: LOOM_DB_URL, ...POOL_OPTS });

// An idle client dropped by the server emits 'error' on the pool; unhandled it
// would crash the process. Log and let the pool retire the client.
appDb.on("error", (err) => console.error("[db] appDb idle client error:", err.message));
domainDb.on("error", (err) => console.error("[db] domainDb idle client error:", err.message));
loomDb.on("error", (err) => console.error("[db] loomDb idle client error:", err.message));

/** Close every pool (graceful shutdown). */
export async function closePools(): Promise<void> {
  await Promise.allSettled([appDb.end(), domainDb.end(), loomDb.end()]);
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
