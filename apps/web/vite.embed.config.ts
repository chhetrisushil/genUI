import { resolve } from "node:path";
import { defineConfig } from "vite";

// Library build for the distributable <genui-page> web component: a single,
// self-contained IIFE bundle (Lit + widgets + SDK + the one linked loom CJS pkg all
// inlined — no externals) that self-registers <genui-page> on load. Emitted into
// the SPA's dist/ (emptyOutDir:false, run AFTER the SPA build) so the server serves
// it at /genui-page.js on the same origin as the public API.
const LOOM_LINKED_CJS = /loom(-ui)?[\\/]packages[\\/].*\.js$/;

export default defineConfig({
  optimizeDeps: {
    include: [
      "@loom/projection-runtime",
      "@loom/blueprint-runtime",
      "@loom-ui/core",
      "@loom-ui/hydration/client",
    ],
  },
  resolve: { dedupe: ["lit"] },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: false,
    commonjsOptions: { include: [/node_modules/, LOOM_LINKED_CJS] },
    lib: {
      entry: resolve(__dirname, "src/genui-page.ts"),
      formats: ["iife"],
      name: "GenUIPage",
      fileName: () => "genui-page.js",
    },
  },
});
