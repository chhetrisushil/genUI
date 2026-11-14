import { defineConfig } from "vitest/config";

// Default (unit) run: hermetic, DB-free. Integration tests carry a `.itest.ts`
// suffix and are EXCLUDED here — they run under vitest.integration.config.ts
// (`pnpm test:integration`) against a real Postgres.
export default defineConfig({
  // @loomwork/* publish require-only exports — resolve them the same way under Vite.
  resolve: { conditions: ["require", "default"] },
  test: {
    environment: "node",
    // Points every DB URL at an unreachable address: a unit test must never touch a database.
    setupFiles: ["./test/unitDbBackstop.ts"],
    exclude: ["**/node_modules/**", "**/dist/**", "**/*.itest.ts", ".loom/**"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html", "lcov"],
      reportsDirectory: "./coverage",
      include: ["app/**/*.ts"],
      exclude: ["app/**/*.test.ts", "app/loom.gen.ts", "**/*.d.ts"],
    },
  },
});
