import { defineConfig } from "vitest/config";

// Integration run: only `.itest.ts` files, against a real Postgres (see
// apps/server/test/db.ts). The globalSetup creates a per-run SCRATCH database pair
// (genui_intl_* / genui_intd_*) on the server TEST_DATABASE_URL_* / DATABASE_URL_* name, points every
// URL at it and drops it at the end; the dev `genui_loom` is never touched (testDbGuard refuses it).
// Serial + longer timeout since they migrate/seed.
export default defineConfig({
  resolve: { conditions: ["require", "default"] },
  test: {
    globalSetup: ["./test/integrationGlobalSetup.ts"],
    setupFiles: ["./test/integrationSetupFile.ts"],
    environment: "node",
    include: ["**/*.itest.ts"],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    fileParallelism: false, // shared DB — avoid cross-suite races on the same tables
  },
});
