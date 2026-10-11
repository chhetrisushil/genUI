import { describe, expect, it } from "vitest";
import {
  LEGACY_OBJECTS,
  LegacyDatabaseRefused,
  assertNoLegacyObjects,
  readLegacyObjects,
  refusalMessage,
} from "./legacyGuard";

// DB-free: a fake `Queryable` returns the rows we hand it. The SQL itself (that it really sees the
// table and the columns) is proved against Postgres in test/legacy-guard.itest.ts.
const dbWith = (found: string[]) =>
  ({ query: async () => ({ rows: found.map((f) => ({ found: f })) }) }) as never;

describe("the pre-6.3 boot guard", () => {
  it("boots a database that holds no legacy object", async () => {
    expect(await readLegacyObjects(dbWith([]))).toEqual([]);
    await expect(assertNoLegacyObjects(dbWith([]))).resolves.toBeUndefined();
  });

  it.each(LEGACY_OBJECTS)("refuses a database that still holds %s", async (obj) => {
    await expect(assertNoLegacyObjects(dbWith([obj]))).rejects.toBeInstanceOf(
      LegacyDatabaseRefused
    );
  });

  it("the refusal says what to do", () => {
    expect(refusalMessage(["app.blueprint_versions"])).toContain(
      "this server cannot open a pre-6.3 database; restore it with a 6.3-era release and run the drop first"
    );
  });
});
