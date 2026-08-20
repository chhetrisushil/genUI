import { resolve } from "node:path";
import { type Plugin, defineConfig } from "vite";

// A published dashboard lives at /a/:token — a chrome-less, login-free page
// (public.html). Vite's dev server would SPA-fall-back /a/* to index.html (the
// authoring shell); this middleware serves the public entry instead, while the
// browser URL stays /a/:token so the page can read the token from the path.
function publicDevRoute(): Plugin {
  return {
    name: "authoring-public-dev-route",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        if (req.url && /^\/a\/[^/?]+/.test(req.url.split("?")[0])) req.url = "/public.html";
        next();
      });
    },
  };
}

// The authoring app is a separate deployable from the end-user studio (apps/web).
// It shares the same backend: /api/* is proxied to the server in dev. Distinct
// port (5174) so both apps can run side by side.
export default defineConfig({
  plugins: [publicDevRoute()],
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
      // Two entries: the authoring shell and the chrome-less public page (/a/:token).
      input: {
        main: resolve(__dirname, "index.html"),
        public: resolve(__dirname, "public.html"),
      },
    },
  },
});
