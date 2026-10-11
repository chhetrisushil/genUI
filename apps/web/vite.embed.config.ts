import { resolve } from "node:path";
import { defineConfig } from "vite";

// Library build for the distributable <genui-page> web component: a single,
// self-contained IIFE bundle (Lit + widgets + SDK + the linked loom/loom-ui ESM
// builds all inlined — no externals) that self-registers <genui-page> on load. Emitted into
// the SPA's dist/ (emptyOutDir:false, run AFTER the SPA build) so the server serves
// it at /genui-page.js on the same origin as the public API.
export default defineConfig({
  resolve: { dedupe: ["lit"] },
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, "src/genui-page.ts"),
      formats: ["iife"],
      name: "GenUIPage",
      fileName: () => "genui-page.js",
    },
  },
});
