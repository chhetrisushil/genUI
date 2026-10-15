import { assertScratchOnly } from "./testDbGuard";

// Runs in every integration test worker, before the test file's imports. The globalSetup points every
// URL at the run's scratch pair and workers inherit it; this makes that an ASSERTION rather than an
// assumption: if a worker somehow sees the developer's `genui_loom` / `genui_domain` (or an unset URL
// that would fall back to them), the file fails before any test code can connect.
assertScratchOnly({
  TEST_DATABASE_URL_LOOM: process.env.TEST_DATABASE_URL_LOOM,
  DATABASE_URL_LOOM: process.env.DATABASE_URL_LOOM,
  TEST_DATABASE_URL_DOMAIN: process.env.TEST_DATABASE_URL_DOMAIN,
  DATABASE_URL_DOMAIN: process.env.DATABASE_URL_DOMAIN,
});
