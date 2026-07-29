import { defineConfig } from "vite";

// The authoring app is a separate deployable from the end-user studio (apps/web).
// It shares the same backend: /api/* is proxied to the server in dev. Distinct
// port (5174) so both apps can run side by side.
export default defineConfig({
  server: {
    port: 5174,
    proxy: {
      "/api": { target: "http://localhost:8787", changeOrigin: false },
    },
  },
  build: { target: "es2022" },
});
