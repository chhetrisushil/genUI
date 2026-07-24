import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DomainTool, type RegionResolver, makeDomainTools } from "../app/domain/tools";
import { seedDomainDb } from "./db";

// Contract/integration for the domain tools against the seeded Postgres, exercising
// their DI seam run(args, pool, regions) directly. The seed is deterministic in
// shape/counts but its dates are now()-relative, so assertions use a relative
// window + relative comparisons (region RBAC monotonicity), never absolute values.

// alice sees all regions; bob is scoped to EMEA (the app-tables.sql RBAC demo).
const ALL_REGIONS: RegionResolver = async () => ["NA", "EMEA", "APAC", "LATAM"];
const EMEA_ONLY: RegionResolver = async () => ["EMEA"];

const to = new Date().toISOString();
const from = new Date(Date.now() - 30 * 86_400_000).toISOString();

let pool: Pool;
let byName: Map<string, DomainTool>;
const run = (name: string, args: Record<string, unknown>, regions: RegionResolver) =>
  byName.get(name)!.run(args, pool, regions);

beforeAll(async () => {
  pool = await seedDomainDb();
  byName = new Map(makeDomainTools().map((t) => [t.name, t]));
});

afterAll(async () => {
  await pool?.end();
});

describe("domain tools — shape", () => {
  it("sales.summary returns backend-native totals", async () => {
    const r = (await run("sales.summary", { from, to }, ALL_REGIONS)) as {
      gross_cents: number;
      orders: number;
      aov_cents: number;
    };
    expect(r.gross_cents).toBeGreaterThan(0);
    expect(r.orders).toBeGreaterThan(0);
    expect(r.aov_cents).toBeGreaterThan(0);
  });

  it("regions.list returns the four seeded regions", async () => {
    const r = (await run("regions.list", {}, ALL_REGIONS)) as { regions: unknown[] };
    expect(r.regions).toHaveLength(4);
  });

  it("inventory.levels returns items", async () => {
    const r = (await run("inventory.levels", {}, ALL_REGIONS)) as { items: unknown[] };
    expect(Array.isArray(r.items)).toBe(true);
    expect(r.items.length).toBeGreaterThan(0);
  });
});

describe("domain tools — region RBAC (effectiveRegions intersection)", () => {
  it("revenue_by_region returns every region for an all-access user", async () => {
    const r = (await run("sales.revenue_by_region", { from, to }, ALL_REGIONS)) as {
      rows: { region: string }[];
    };
    expect(r.rows.map((x) => x.region).sort()).toEqual(["APAC", "EMEA", "LATAM", "NA"]);
  });

  it("scopes revenue_by_region to only the user's allowed region", async () => {
    const r = (await run("sales.revenue_by_region", { from, to }, EMEA_ONLY)) as {
      rows: { region: string }[];
    };
    expect(r.rows.map((x) => x.region)).toEqual(["EMEA"]);
  });

  it("an EMEA-scoped total is strictly less than the all-regions total", async () => {
    const all = (await run("sales.summary", { from, to }, ALL_REGIONS)) as { gross_cents: number };
    const emea = (await run("sales.summary", { from, to }, EMEA_ONLY)) as { gross_cents: number };
    expect(emea.gross_cents).toBeGreaterThan(0);
    expect(emea.gross_cents).toBeLessThan(all.gross_cents); // EMEA ⊂ all regions
  });

  it("an explicit region outside the user's grant yields no data", async () => {
    // bob asks for NA but is only granted EMEA → effectiveRegions → ["__none__"].
    const r = (await run("sales.revenue_by_region", { from, to, region: "NA" }, EMEA_ONLY)) as {
      rows: unknown[];
    };
    expect(r.rows).toHaveLength(0);
  });
});
