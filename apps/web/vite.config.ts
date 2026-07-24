import { resolve } from "node:path";
import { defineConfig } from "vite";

// The browser bundle imports exactly one loom package — @loom/projection-runtime,
// whose InMemoryProjectionRuntime backs the SDK's fine-grained hydration store
// (loom's subscribeSelector). It is pure in-memory JS (no node builtins), but loom
// ships CommonJS and is consumed via pnpm `link:`, so it resolves OUTSIDE
// node_modules. We therefore must (a) let esbuild pre-bundle it in dev, and
// (b) widen @rollup/plugin-commonjs's scope so it interops the linked CJS file in
// the production build (its default `include` is /node_modules/ only, which the
// linked real path misses — that mismatch is what breaks the named import).
const LOOM_LINKED_CJS = /loom[\\/]packages[\\/].*\.js$/;

export default defineConfig({
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: false,
      },
    },
  },
  optimizeDeps: {
    include: ["@loom/projection-runtime"],
  },
  build: {
    target: "es2022",
    commonjsOptions: {
      include: [/node_modules/, LOOM_LINKED_CJS],
    },
    // Two entries: the main studio SPA and the chrome-less public embed (served at
    // /p/:token). The embed shares the widget/render code but none of the app shell.
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        embed: resolve(__dirname, "embed.html"),
      },
    },
  },
});
