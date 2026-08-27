import * as path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Browser e2e against the REAL server serving the built SPA on a single origin, in
// offline mode (deterministic generation) + seeded DB. globalSetup builds the web
// app; webServer boots the server (e2e/boot-server.ts migrates+seeds first) and
// Playwright manages its lifecycle. Selector-only (no data-testid) — Playwright's
// role/text/css engines pierce open shadow DOM, which every genUI component uses.

const PORT = Number(process.env.E2E_HTTP_PORT ?? 18787);
const BASE = `http://localhost:${PORT}`;
const TSX = path.join(__dirname, "../apps/server/node_modules/.bin/tsx");

const DB_LOOM =
  process.env.TEST_DATABASE_URL_LOOM ??
  process.env.DATABASE_URL_LOOM ??
  "postgres://genui:genui_dev_password@localhost:5433/genui_loom?sslmode=disable";
const DB_DOMAIN =
  process.env.TEST_DATABASE_URL_DOMAIN ??
  process.env.DATABASE_URL_DOMAIN ??
  "postgres://genui:genui_dev_password@localhost:5433/genui_domain?sslmode=disable";

export default defineConfig({
  testDir: "./journeys",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  globalSetup: "./global-setup.ts",
  use: {
    baseURL: BASE,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `${TSX} e2e/boot-server.ts`,
    cwd: path.resolve(__dirname, ".."),
    url: `${BASE}/api/health`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      GENUI_LLM_OFFLINE: "1",
      // Golden plan corpus: lets a journey ask for a specific recorded plan by
      // name (`corpus:<name>`). Unmatched prompts — which is every other
      // journey — fall through to the canned offline dashboard unchanged, and a
      // unit test asserts no corpus matcher can steal one of their prompts.
      GENUI_LLM_CORPUS: path.join(__dirname, "../apps/server/test/corpus/plans"),
      GENUI_HTTP_PORT: String(PORT),
      GENUI_MCP_PORT: String(Number(process.env.E2E_MCP_PORT ?? 18788)),
      GENUI_AUTH_SECRET: "e2e-secret",
      DATABASE_URL_LOOM: DB_LOOM,
      DATABASE_URL_DOMAIN: DB_DOMAIN,
    },
  },
});
