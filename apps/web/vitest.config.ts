import { defineConfig } from "vitest/config";

// happy-dom, as packages/widgets-lit: Lit renders into shadow roots with constructable stylesheets.
// `dedupe: ["lit"]`: genUI's Lit and the linked loom-ui's would otherwise load twice (the same
// rule as the vite configs), and two Lits cannot share one element's update cycle.
export default defineConfig({
  resolve: { dedupe: ["lit"] },
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.ts"],
    // The linked loom-ui packages and Lit go through the same module graph as the app, or the
    // externalised copy and the inlined copy are two Lits.
    server: { deps: { inline: [/@loom-ui\//, /^lit/, /^@lit\//] } },
  },
});
