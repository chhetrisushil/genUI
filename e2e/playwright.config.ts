import * as path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { e2eDatabases } from "./lib/scratchDbs";

// Browser e2e against the REAL server serving the built SPA on a single origin, in
// offline mode (deterministic generation) + seeded DB. globalSetup builds the web
// app; webServer boots the server (e2e/boot-server.ts migrates+seeds first) and
// Playwright manages its lifecycle. Selector-only (no data-testid) — Playwright's
// role/text/css engines pierce open shadow DOM, which every genUI component uses.

const PORT = Number(process.env.E2E_HTTP_PORT ?? 18787);
const BASE = `http://localhost:${PORT}`;
// The authoring app (apps/authoring) is served by the SAME server, under /authoring/ — the
// production path (apps/server/app/http/authoringStatic.ts), no second origin or proxy. The trailing
// slash matters: a journey's relative `goto("./")` resolves against it.
const AUTHORING_BASE = `${BASE}/authoring/`;
const TSX = path.join(__dirname, "../apps/server/node_modules/.bin/tsx");

// The run's own scratch databases (e2e/lib/scratchDbs.ts) — never the developer's `genui_loom`.
const { loom: DB_LOOM, domain: DB_DOMAIN } = e2eDatabases();

export default defineConfig({
  testDir: "./journeys",
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [["list"]],
  globalSetup: "./global-setup.ts",
  globalTeardown: "./global-teardown.ts",
  use: {
    baseURL: BASE,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: /authoring\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "authoring",
      testMatch: /authoring\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"], baseURL: AUTHORING_BASE },
    },
  ],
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
      // Its own MCP Apps port too, so e2e never collides with a dev server running on the default 8789.
      GENUI_MCP_APPS_PORT: String(Number(process.env.E2E_MCP_APPS_PORT ?? 18789)),
      GENUI_AUTH_SECRET: "e2e-secret",
      // Both spellings, so the app AND the test bootstrap (migrate/seed) dial the scratch pair even
      // when the ambient env carries TEST_DATABASE_URL_* (CI does).
      DATABASE_URL_LOOM: DB_LOOM,
      DATABASE_URL_DOMAIN: DB_DOMAIN,
      TEST_DATABASE_URL_LOOM: DB_LOOM,
      TEST_DATABASE_URL_DOMAIN: DB_DOMAIN,
    },
  },
});
