import { defineConfig } from "vitest/config";

// esbuild (vitest's transformer) defaults to the classic JSX runtime, which needs
// React in scope. Match the app's tsconfig: use the automatic runtime so the
// .tsx tests transform the same way the built app does.
export default defineConfig({
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
  },
});
