import { resolve } from "node:path";
import { type Plugin, defineConfig } from "vite";

// In dev, the production server maps /p/:token → embed.html (the chrome-less public
// page). Vite's dev server otherwise SPA-falls-back /p/* to index.html — loading the
// studio, which then routes to home — so a published "Public URL" appears broken in
// dev. This middleware reproduces the prod mapping: /p/* is served the embed entry
// (transformed by Vite), while the browser URL stays /p/:token so the embed element
// reads the token from location.pathname.
function embedDevRoute(): Plugin {
  return {
    name: "genui-embed-dev-route",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url && /^\/p\/[^/?]+/.test(req.url.split("?")[0])) req.url = "/embed.html";
        next();
      });
    },
  };
}

// The browser bundle imports two linked loom-family entries — @loom/projection-runtime,
// whose InMemoryProjectionRuntime backs the SDK's fine-grained hydration store
// (loom's subscribeSelector), and @loom-ui/hydration/client, the browser-safe split
// hydration controller + store (loom-ui gap G3). Both are pure in-memory JS (no node
// builtins), but loom and loom-ui ship CommonJS and are consumed via pnpm `link:`, so they resolve OUTSIDE
// node_modules. We therefore must (a) let esbuild pre-bundle it in dev, and
// (b) widen @rollup/plugin-commonjs's scope so it interops the linked CJS file in
// the production build (its default `include` is /node_modules/ only, which the
// linked real path misses — that mismatch is what breaks the named import).
const LOOM_LINKED_CJS = /loom(-ui)?[\\/]packages[\\/].*\.js$/;

export default defineConfig({
  plugins: [embedDevRoute()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: false,
      },
      // Locale catalogues live in repo-root locales/ and are served by the API
      // server, not bundled — so dev has to reach the same place prod does.
      // Without this Vite's SPA fallback would answer them with index.html.
      "/locales": {
        target: "http://localhost:8787",
        changeOrigin: false,
      },
    },
  },
  optimizeDeps: {
    include: [
      "@loom/projection-runtime",
      "@loom/blueprint-runtime",
      "@loom-ui/core",
      "@loom-ui/hydration/client",
    ],
  },
  // genUI's Lit and loom-ui's would otherwise both ship (pre-flight P34).
  resolve: { dedupe: ["lit"] },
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
