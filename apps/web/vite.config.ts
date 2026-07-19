import { defineConfig } from "vite";

// The browser bundle never imports loom (@genui/shared is the only contract),
// so no CJS/require-condition gymnastics are needed here.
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
  build: { target: "es2022" },
});
