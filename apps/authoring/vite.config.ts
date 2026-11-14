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

// The browser bundle imports only browser-safe linked entries (`@loomwork/ui-core/browser`,
// `@loomwork/ui-hydration/client`); loom and loom-ui publish ESM builds for them, so they need no
// CommonJS interop. `scripts/assert-build.mjs` fails the build if the output ever carries the main
// entry's `node:crypto`.

// The authoring app is a separate deployable from the end-user studio (apps/web).
// It shares the same backend: /api/* is proxied to the server in dev. Distinct
// port (5174) so both apps can run side by side.
export default defineConfig({
  base: BASE,
  plugins: [publicDevRoute()],
  // genUI's Lit and loom-ui's would otherwise both ship.
  resolve: { dedupe: ["lit"] },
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
    rollupOptions: {
      // A Node builtin reaching the browser bundle (`node:crypto` through `@loomwork/ui-core`'s main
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
