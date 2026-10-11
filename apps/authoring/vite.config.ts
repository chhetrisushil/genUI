import { resolve } from "node:path";
import { type Plugin, defineConfig } from "vite";

// The main server serves the built app under this prefix (apps/server/app/http/authoringStatic.ts),
// so every asset URL is emitted under it. API and locale requests stay absolute and same-origin.
const BASE = "/authoring/";

// A published dashboard lives at /authoring/a/:token — a chrome-less, login-free page
// (public.html). Vite's dev server would SPA-fall-back /authoring/a/* to index.html (the
// authoring shell); this middleware serves the public entry instead, while the
// browser URL stays /authoring/a/:token so the page can read the token from the path.
function publicDevRoute(): Plugin {
  return {
    name: "authoring-public-dev-route",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url && /^\/authoring\/a\/[^/?]+/.test(req.url.split("?")[0]))
          req.url = `${BASE}public.html`;
        next();
      });
    },
  };
}

// The browser bundle imports linked loom-family entries — @loom/projection-runtime (the
// InMemoryProjectionRuntime behind the canvas's HydrationStore), @loom/blueprint-runtime and
// loom-ui's renderer — that ship CommonJS and resolve OUTSIDE node_modules through pnpm `link:`.
// So (a) esbuild must pre-bundle them in dev and (b) @rollup/plugin-commonjs's scope is widened
// to the linked real path, exactly as apps/web does. Only browser-safe entries are imported
// (`@loom-ui/core/browser`, `@loom-ui/hydration/client`); `scripts/assert-build.mjs` fails the
// build if the output ever carries the main entry's `node:crypto`.
const LOOM_LINKED_CJS = /loom(-ui)?[\\/]packages[\\/].*\.js$/;

// The authoring app is a separate deployable from the end-user studio (apps/web).
// It shares the same backend: /api/* is proxied to the server in dev. Distinct
// port (5174) so both apps can run side by side.
export default defineConfig({
  base: BASE,
  plugins: [publicDevRoute()],
  // genUI's Lit and loom-ui's would otherwise both ship.
  resolve: { dedupe: ["lit"] },
  optimizeDeps: {
    include: [
      "@loom/projection-runtime",
      "@loom/blueprint-runtime",
      "@loom-ui/core/browser",
      "@loom-ui/hydration/client",
    ],
  },
  server: {
    port: 5174,
    proxy: {
      "/api": { target: "http://localhost:8787", changeOrigin: false },
      // Locale catalogues are served from repo-root locales/ by the API server;
      // Vite's SPA fallback would otherwise answer them with index.html.
      "/locales": { target: "http://localhost:8787", changeOrigin: false },
    },
  },
  build: {
    target: "es2022",
    commonjsOptions: { include: [/node_modules/, LOOM_LINKED_CJS] },
    rollupOptions: {
      // A Node builtin reaching the browser bundle (`node:crypto` through `@loom-ui/core`'s main
      // entry) is a Vite WARNING and a runtime failure: fail the build on it instead.
      onwarn(warning, defaultHandler) {
        if (/externalized for browser compatibility/.test(warning.message))
          throw new Error(`the authoring bundle must be browser-clean: ${warning.message}`);
        defaultHandler(warning);
      },
      // Two entries: the authoring shell and the chrome-less public page (/a/:token).
      input: {
        main: resolve(__dirname, "index.html"),
        public: resolve(__dirname, "public.html"),
      },
    },
  },
});
