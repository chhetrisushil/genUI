import { defineConfig } from "vitest/config";

export default defineConfig({
  // @loom/* publish require-only exports — resolve them the same way under Vite.
  resolve: { conditions: ["require", "default"] },
  test: { environment: "node" },
});
