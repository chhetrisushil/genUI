import { readFileSync } from "node:fs";
import * as path from "node:path";
import { migratePostgresStores } from "@loom/plugin-postgres";
import { Pool } from "pg";
import { migrateAppTables } from "../app/store/migrate";
import { assertTestDbTarget, targetFromUrl } from "./testDbGuard";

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
export async function migrateLoomDb(): Promise<Pool> {
  const pool = new Pool({ connectionString: TEST_LOOM_URL, max: 4 });
  await bootstrapLoomDb(pool);
  return pool;
}

/** The runtime bootstrap order on any pool (the shared test DB, or a scratch database a test made). */
export async function bootstrapLoomDb(pool: Pool): Promise<void> {
  await assertTestPool(pool); // before ANY schema is created: a wrongly pointed run touches nothing
  await migratePostgresStores(pool);
  await pool.query(readFileSync(APP_TABLES_SQL_PATH, "utf8"));
  await dropLegacyObjectsForTest(pool);
  await migrateAppTables(pool); // re-adds the `v_` CHECK constraints the legacy DDL of an older branch removed
}

/**
 * Test DB only: an older branch's test infra may have recreated legacy objects (the pre-6.3 table
 * `app.blueprint_versions`, the `public_layout` / `private_manifest` checkpoint columns, and it also
 * removes the `v_` CHECK constraints). The shared test database is used by every branch, so every test
 * bootstrap normalises it to the post-6.3 baseline: drop them here, then `migrateAppTables` re-adds the
 * CHECKs. NEVER import this from production code: the server's `legacyGuard` REFUSES such a database
 * (noLegacyWorld.test.ts asserts `app/` never reaches this file).
 *
 * HARD GUARD (testDbGuard.ts): throws before touching anything unless this is a test context
 * (VITEST, or GENUI_E2E=1) AND the pool's database is an allowed test database. The URL falls back to
 * DATABASE_URL_LOOM and the dev default, so without this a run pointed at a real database would drop data.
 */
export async function dropLegacyObjectsForTest(pool: Pool): Promise<void> {
  await assertTestPool(pool);
  await pool.query("DROP TABLE IF EXISTS app.blueprint_versions");
  await pool.query(
    "ALTER TABLE IF EXISTS app.checkpoints DROP COLUMN IF EXISTS public_layout, DROP COLUMN IF EXISTS private_manifest"
  );
}

/** The testDbGuard check for a pool: the database it is connected to must be an allowed test database. */
async function assertTestPool(pool: Pool): Promise<void> {
  const opts =
    (
      pool as unknown as {
        options?: {
          connectionString?: string;
          host?: string;
          port?: number;
          database?: string;
          user?: string;
        };
      }
    ).options ?? {};
  const fromUrl =
    opts.connectionString !== undefined ? targetFromUrl(opts.connectionString) : undefined;
  const { rows } = await pool.query<{ db: string }>("SELECT current_database() AS db");
  assertTestDbTarget({
    database: rows[0]?.db ?? "",
    host: fromUrl?.host ?? opts.host ?? "",
    port: fromUrl?.port ?? opts.port ?? 5432,
    ...(fromUrl?.user !== undefined || opts.user !== undefined
      ? { user: fromUrl?.user ?? opts.user }
      : {}),
  });
}

/** The history the legacy drop left in a migrated database: never truncated by a suite. */
const HISTORY_TABLES = ["users", "legacy_archive", "drop_state", "schema_migrations"];

/** Truncate the mutable app.* tables between suites, keeping schema + the seeded
 * reference users and the drop's history tables. Discovers tables dynamically so it survives schema changes. */
export async function resetAppTables(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'app' AND tablename <> ALL($1)",
    [HISTORY_TABLES]
  );
  if (rows.length === 0) return;
  const list = rows.map((r) => `app.${r.tablename}`).join(", ");
  await pool.query(`TRUNCATE ${list} RESTART IDENTITY CASCADE`);
}

/**
 * loom's per-execution tables: the event log and everything keyed by an execution id. Nothing in
 * the test infra ever cleared them, so the shared test database's log only grew — 58k executions
 * (351k events, 864 MB) by 2026-10-12 — and every e2e boot's orphan sweep folded all of it.
 */
const LOOM_LOG_TABLES = ["events", "snapshots", "fences", "leases", "timers", "refs", "lineage"];

/**
 * Empty loom's event log (and the tables keyed by its executions) in a TEST database, together with
 * the app tables that reference those executions — the two are one state, and keeping either half
 * leaves the other pointing at nothing. Guarded like every other normalisation: it throws unless
 * this is a test context AND an allowed test database (testDbGuard.ts). Not `RESTART IDENTITY`:
 * the store-assigned incarnation sequence (loom ADR 0129) stays monotonic across a reset.
 *
 * For a run that owns the database for its whole duration (the e2e server boot, under the itest
 * lock). Never from a suite that shares the database with another one running beside it.
 */
export async function resetLoomLog(pool: Pool): Promise<void> {
  await assertTestPool(pool);
  const { rows } = await pool.query<{ t: string }>(
    "SELECT tablename AS t FROM pg_tables WHERE schemaname = current_schema() AND tablename = ANY($1)",
    [LOOM_LOG_TABLES]
  );
  if (rows.length > 0) await pool.query(`TRUNCATE ${rows.map((r) => r.t).join(", ")}`);
  await resetAppTables(pool);
}
