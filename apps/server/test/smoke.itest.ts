import type { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrateLoomDb, seedDomainDb } from "./db";

// Smoke test for the test-DB harness itself (Phase 1). Proves seed + migrate
// produce the deterministic domain data and the full app schema with seeded
// users — the foundation every later integration/API test builds on. Runs only
// under `test:integration` (the `.itest.ts` suffix is excluded from `pnpm test`).

let domain: Pool;
let loom: Pool;

beforeAll(async () => {
  [domain, loom] = await Promise.all([seedDomainDb(), migrateLoomDb()]);
});

afterAll(async () => {
  await Promise.all([domain?.end(), loom?.end()]);
});

it("seeds the deterministic domain data", async () => {
  const regions = await domain.query("SELECT count(*)::int AS n FROM regions");
  expect(regions.rows[0].n).toBe(4); // NA, EMEA, APAC, LATAM (fixed)
  const products = await domain.query("SELECT count(*)::int AS n FROM products");
  expect(products.rows[0].n).toBe(24); // fixed SKU set
  const orders = await domain.query("SELECT count(*)::int AS n FROM orders");
  expect(orders.rows[0].n).toBeGreaterThan(0); // seeded 90 days
});

it("migrates the app schema with seeded reference users", async () => {
  const users = await loom.query<{ id: string }>("SELECT id FROM app.users ORDER BY id");
  expect(users.rows.map((r) => r.id)).toEqual(expect.arrayContaining(["alice", "bob"]));
  // A migrateAppTables-created table exists (the FK-dependent second stage ran).
  const patches = await loom.query("SELECT to_regclass('app.agent_surface_patches') AS t");
  expect(patches.rows[0].t).not.toBeNull();
});
