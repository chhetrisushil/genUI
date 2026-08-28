import { defineConfig } from "vitest/config";

// Two environments in one package, because the code splits cleanly in two:
//
//   - the geometry, formatting and a11y helpers are pure functions over a
//     CanonicalDataShape and need no DOM at all;
//   - the widgets themselves are Lit elements, which need one.
//
// happy-dom rather than jsdom: Lit 3 renders into a ShadowRoot and uses
// constructable stylesheets, which happy-dom supports natively — under jsdom the
// same components need a polyfill shim before they will even upgrade.
export default defineConfig({
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.ts"],
  },
});
