import { defineConfig } from "vitest/config";

// happy-dom, as packages/widgets-lit: Lit renders into shadow roots with constructable stylesheets.
export default defineConfig({ test: { environment: "happy-dom", include: ["src/**/*.test.ts"] } });
