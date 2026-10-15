import type { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { assertTestPool, bootstrapLoomDb, dropLegacyObjectsForTest, resetAppTables } from "./db";
import { assertScratchOnly, assertTestDbTarget, targetFromUrl } from "./testDbGuard";

const T = { VITEST: "true" } as const;
const dev = { database: "genui_loom", host: "127.0.0.1", port: 5433 };

describe("the test-DB guard in front of dropLegacyObjectsForTest", () => {
  it("allows only a scratch database (local, or on the explicit test URL's server)", () => {
    for (const host of ["127.0.0.1", "localhost"])
      expect(() =>
        assertTestDbTarget({ ...dev, host, database: "genui_intl_4242_ab12cd" }, T)
      ).not.toThrow();
    expect(() =>
      assertTestDbTarget({ ...dev, database: "genui_legacyguard_4242_ab12cd", port: 6000 }, T)
    ).not.toThrow();
    const env = { ...T, TEST_DATABASE_URL_LOOM: "postgres://u:secret@db.ci.internal:5432/ci_loom" };
    const ci = { database: "ci_loom", host: "db.ci.internal", port: 5432, user: "u" };
    // a scratch database on the explicit test URL's server
    expect(() => assertTestDbTarget({ ...ci, database: "genui_intl_9_zz09aa" }, env)).not.toThrow();
    // ...but NOT the named database that URL points at, and NOT the developer's databases
    expect(() => assertTestDbTarget(ci, env)).toThrow(/not an allowed|only a scratch/);
    expect(() => assertTestDbTarget(dev, T)).toThrow(/only a scratch database/);
    expect(() => assertTestDbTarget({ ...dev, database: "genui_domain" }, T)).toThrow(
      /only a scratch database/
    );
    expect(() =>
      assertTestDbTarget(dev, {
        ...T,
        TEST_DATABASE_URL_LOOM: "postgres://u@127.0.0.1:5433/genui_loom",
      })
    ).toThrow(/only a scratch database/);
  });

  it("e2e context (GENUI_E2E=1) counts as a test context", () => {
    expect(() =>
      assertTestDbTarget({ ...dev, database: "genui_e2el_1_abcdef" }, { GENUI_E2E: "1" })
    ).not.toThrow();
  });

  it("refuses outside a test context", () => {
    expect(() => assertTestDbTarget(dev, {})).toThrow(/not a test context/);
    expect(() => assertTestDbTarget(dev, { VITEST: "" })).toThrow(/not a test context/);
    expect(() => assertTestDbTarget(dev, { GENUI_E2E: "0" })).toThrow(/not a test context/);
  });

  it("refuses a database that is not allowed, and names only the database", () => {
    expect(() => assertTestDbTarget({ ...dev, database: "genui_prod" }, T)).toThrow(
      /database "genui_prod".*only a scratch database/
    );
    // a name that merely resembles a scratch name
    expect(() => assertTestDbTarget({ ...dev, database: "genui_loom_backup" }, T)).toThrow(
      /only a scratch/
    );
    expect(() => assertTestDbTarget({ ...dev, database: "genui_x_1_abcde" }, T)).toThrow(
      /only a scratch/
    );
  });

  it("refuses a non-local host, even for an allowed name", () => {
    expect(() => assertTestDbTarget({ ...dev, host: "prod-db.example.com" }, T)).toThrow(
      /host is not local/
    );
    expect(() =>
      assertTestDbTarget(
        { database: "genui_a_1_abcdef", host: "prod-db.example.com", port: 5433 },
        T
      )
    ).toThrow(/only a scratch/);
  });

  it("an explicit URL allows only its own database, and an error never carries the URL or password", () => {
    const env = {
      ...T,
      TEST_DATABASE_URL_LOOM: "postgres://u:hunter2@db.ci.internal:5432/ci_loom",
    };
    let message = "";
    try {
      assertTestDbTarget({ database: "real_loom", host: "db.ci.internal", port: 5432 }, env);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/real_loom/);
    expect(message).not.toMatch(/hunter2|postgres:\/\//);
  });

  it("parses a connection string's target", () => {
    expect(targetFromUrl("postgres://a:b@localhost:5433/genui_loom?sslmode=disable")).toEqual({
      database: "genui_loom",
      host: "localhost",
      port: 5433,
      user: "a",
    });
  });

  it("refuses a connection string whose query parameters could redirect the connection", () => {
    for (const q of [
      "host=remote.example",
      "hostaddr=10.0.0.9",
      "port=6543",
      "dbname=prod",
      "service=prod",
    ])
      expect(() => targetFromUrl(`postgres://a@localhost:5433/genui_loom?${q}`), q).toThrow(
        /query parameter/
      );
  });

  it("bootstrapLoomDb refuses BEFORE creating any schema on a pool aimed at a disallowed database", async () => {
    const seen: string[] = [];
    const pool = {
      options: { connectionString: "postgres://u@127.0.0.1:5433/prod" },
      query: async (sql: string) => {
        seen.push(sql);
        return { rows: [{ db: "prod" }] };
      },
    } as unknown as Pool;
    await expect(bootstrapLoomDb(pool)).rejects.toThrow(/not allowed|refusing/);
    expect(seen).toEqual([]); // refused from the connection string: not even a SELECT was sent
  });

  it("dropLegacyObjectsForTest throws BEFORE any DROP on a pool aimed at a disallowed database", async () => {
    const statements: string[] = [];
    const fakePool = (url: string, db: string) =>
      ({
        options: { connectionString: url },
        query: async (sql: string) => {
          statements.push(sql);
          return { rows: [{ db }] };
        },
      }) as unknown as Pool;
    // a real-looking production database on a remote host
    await expect(
      dropLegacyObjectsForTest(
        fakePool("postgres://u:pw@prod.example.com:5432/genui_loom", "genui_loom")
      )
    ).rejects.toThrow(/only a scratch database/);
    // an allowed host with a name outside the allowlist
    await expect(
      dropLegacyObjectsForTest(fakePool("postgres://u:pw@127.0.0.1:5433/genui_prod", "genui_prod"))
    ).rejects.toThrow(/genui_prod/);
    expect(statements.filter((q) => /DROP|ALTER/i.test(q))).toEqual([]);
    // the developer's own database is refused too, with no statement sent at all
    await expect(
      dropLegacyObjectsForTest(fakePool("postgres://u:pw@127.0.0.1:5433/genui_loom", "genui_loom"))
    ).rejects.toThrow(/only a scratch database/);
    expect(statements).toEqual([]);
    // a scratch database does run
    await dropLegacyObjectsForTest(
      fakePool("postgres://u:pw@127.0.0.1:5433/genui_intl_1_abcdef", "genui_intl_1_abcdef")
    );
    expect(statements.some((q) => /DROP TABLE/.test(q))).toBe(true);
  });
});

describe("resetAppTables and the pool guard refuse the developer's database WITHOUT executing SQL", () => {
  const spyPool = (url: string, db: string) => {
    const statements: string[] = [];
    const pool = {
      options: { connectionString: url },
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [{ db, tablename: "dashboards" }] };
      },
    } as unknown as Pool;
    return { pool, statements };
  };

  it.each([
    ["genui_loom", "postgres://genui:pw@127.0.0.1:5433/genui_loom?sslmode=disable"],
    ["genui_loom", "postgres://genui:pw@localhost:5433/genui_loom"],
    ["genui_domain", "postgres://genui:pw@127.0.0.1:5433/genui_domain"],
    ["genui_loom", "postgres://genui:pw@db.ci.internal:5432/genui_loom"],
  ])("resetAppTables on %s (%s) throws before any statement", async (db, url) => {
    const { pool, statements } = spyPool(url, db);
    await expect(resetAppTables(pool)).rejects.toThrow(/only a scratch database/);
    expect(statements).toEqual([]); // no SELECT, and above all no TRUNCATE
  });

  it("a URL that LIES (scratch-looking) is still caught by the server's own current_database()", async () => {
    const { pool, statements } = spyPool(
      "postgres://genui:pw@127.0.0.1:5433/genui_intl_1_abcdef",
      "genui_loom"
    );
    await expect(resetAppTables(pool)).rejects.toThrow(/only a scratch database/);
    expect(statements.filter((q) => /TRUNCATE/i.test(q))).toEqual([]);
    expect(statements).toEqual(["SELECT current_database() AS db"]);
  });

  it("resetAppTables DOES truncate on a scratch database (the guard is not vacuous)", async () => {
    const { pool, statements } = spyPool(
      "postgres://genui:pw@127.0.0.1:5433/genui_intl_1_abcdef",
      "genui_intl_1_abcdef"
    );
    await resetAppTables(pool);
    expect(statements.some((q) => /^TRUNCATE app\.dashboards/.test(q))).toBe(true);
  });

  it("assertTestPool refuses a pool configured by host/database options only", async () => {
    const statements: string[] = [];
    const pool = {
      options: { host: "127.0.0.1", port: 5433, database: "genui_loom" },
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [{ db: "genui_loom" }] };
      },
    } as unknown as Pool;
    await expect(assertTestPool(pool)).rejects.toThrow(/only a scratch database/);
    expect(statements).toEqual([]);
  });
});

describe("the e2e server's scratch-only guard", () => {
  const scratch = "postgres://genui:pw@localhost:5433/genui_e2el_4242_ab12cd?sslmode=disable";

  it("accepts the run's own scratch databases", () => {
    expect(() => assertScratchOnly({ A: scratch })).not.toThrow();
  });

  it("refuses the developer's database, the shared test database, an unset URL, and names only the database", () => {
    const dev = "postgres://genui:secret-pw@localhost:5433/genui_loom?sslmode=disable";
    let msg = "";
    try {
      assertScratchOnly({ DATABASE_URL_LOOM: dev });
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toMatch(/refuses to boot on DATABASE_URL_LOOM database "genui_loom"/);
    expect(msg).not.toContain("secret-pw");
    expect(() => assertScratchOnly({ A: scratch, B: dev })).toThrow(/genui_loom/);
    expect(() => assertScratchOnly({ A: undefined })).toThrow(/not set/);
    expect(() => assertScratchOnly({ A: "not a url" })).toThrow(/not a parseable/);
  });
});
