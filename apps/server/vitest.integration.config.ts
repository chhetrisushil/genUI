import { defineConfig } from "vitest/config";

// Integration run: only `.itest.ts` files, against a real Postgres (see
// apps/server/test/db.ts). Point at dev DBs locally (DATABASE_URL_*) or dedicated
// CI DBs (TEST_DATABASE_URL_*). Serial + longer timeout since they migrate/seed.
export default defineConfig({
  resolve: { conditions: ["require", "default"] },
  test: {
    environment: "node",
    include: ["**/*.itest.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false, // shared DB — avoid cross-suite races on the same tables
  },
});
