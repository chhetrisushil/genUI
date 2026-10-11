import { readFileSync } from "node:fs";
import * as path from "node:path";
import { migratePostgresStores } from "@loom/plugin-postgres";
import { Pool } from "pg";
import { migrateAppTables } from "../app/store/migrate";
import { ensureLegacyDdl } from "../app/store/migrations/legacy/ddl";

// ── Test-DB harness (integration tests) ──────────────────────────────────────
// Provides seeded/migrated Postgres pools for DB-touching integration tests
// (domain tools, MCP contract, store, HTTP/API). Reuses the real migration path
// (loom store + app tables) and the deterministic domain seed (setseed(0.42), so
// counts/shape are stable — but order DATES are now()-relative, so tests must
// assert RELATIVE windows/counts, never absolute dates).
//
// URLs resolve from TEST_DATABASE_URL_* (dedicated test DBs — set in CI), else
// DATABASE_URL_* (the local dev DBs). Integration tests carry a `.itest.ts`
// suffix and run ONLY under `test:integration` (vitest.integration.config.ts) —
// the default `pnpm test` excludes them, so units stay hermetic and DB-free.

try {
  process.loadEnvFile(path.resolve(__dirname, "../../../.env"));
} catch {
  // no .env — rely on the ambient environment (CI sets TEST_DATABASE_URL_*)
}

const DEFAULT_LOOM =
  "postgres://genui:genui_dev_password@localhost:5433/genui_loom?sslmode=disable";
const DEFAULT_DOMAIN =
  "postgres://genui:genui_dev_password@localhost:5433/genui_domain?sslmode=disable";

export const TEST_LOOM_URL =
  process.env.TEST_DATABASE_URL_LOOM ?? process.env.DATABASE_URL_LOOM ?? DEFAULT_LOOM;
export const TEST_DOMAIN_URL =
  process.env.TEST_DATABASE_URL_DOMAIN ?? process.env.DATABASE_URL_DOMAIN ?? DEFAULT_DOMAIN;

const SEED_SQL_PATH = path.resolve(__dirname, "../../../scripts/seed-domain.sql");
// The foundational app schema (app.users + seeded alice/bob, app.dashboards,
// checkpoints, snapshots, share_links, notifications, tool_baselines). migrateAppTables
// ADDS the rest and FK-references these, so app-tables.sql must run FIRST.
const APP_TABLES_SQL_PATH = path.resolve(__dirname, "../../../scripts/app-tables.sql");

/** A freshly-seeded domain-DB pool (deterministic sales/inventory data via
 * scripts/seed-domain.sql — idempotent drops+recreates). For domain-tool and MCP
 * contract tests. Caller closes the pool (`await pool.end()`). */
export async function seedDomainDb(): Promise<Pool> {
  const pool = new Pool({ connectionString: TEST_DOMAIN_URL, max: 4 });
  await pool.query(readFileSync(SEED_SQL_PATH, "utf8"));
  return pool;
}

/** A migrated loom+app DB pool: loom event/snapshot/timer stores, the foundational
 * app schema (app-tables.sql — app.users seeded with alice/bob, dashboards, …), then
 * migrateAppTables for the rest. Mirrors the runtime bootstrap order. Idempotent
 * (CREATE ... IF NOT EXISTS). For store and HTTP/API integration tests. Caller closes. */
export async function migrateLoomDb(opts: { legacy?: boolean } = {}): Promise<Pool> {
  const pool = new Pool({ connectionString: TEST_LOOM_URL, max: 4 });
  await bootstrapLoomDb(pool);
  // A fresh database no longer has the pre-6.3 objects (blueprint_versions, the two legacy
  // checkpoint columns). The migrations' own tests seed a pre-6.3 world, so they ask for them.
  if (opts.legacy === true) await ensureLegacyDdl(pool);
  return pool;
}

/** The runtime bootstrap order on any pool (the shared test DB, or a scratch database a test made). */
export async function bootstrapLoomDb(pool: Pool): Promise<void> {
  await migratePostgresStores(pool);
  await pool.query(readFileSync(APP_TABLES_SQL_PATH, "utf8"));
  await migrateAppTables(pool);
}

/** Truncate the mutable app.* tables between suites, keeping schema + the seeded
 * reference users. Discovers tables dynamically so it survives schema changes. */
export async function resetAppTables(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' AND tablename <> 'users'"
  );
  if (rows.length === 0) return;
  const list = rows.map((r) => `app.${r.tablename}`).join(", ");
  await pool.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}
