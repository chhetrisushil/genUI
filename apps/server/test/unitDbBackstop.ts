// setupFile of the DEFAULT (unit) vitest run: the unit suite is DB-free, so make that an assertion. Every
// URL the store, the domain pools and initAuth read is pointed at an address that cannot connect BEFORE any
// test file imports an app module. A unit test that accidentally reaches the real store/db fails with a
// connection error instead of silently talking to the developer's `genui_loom` / `genui_domain`.
// `process.loadEnvFile` (used by app/store/db.ts and the helpers) never overrides a variable that is
// already set, so the repo `.env` cannot undo this.
export const UNIT_NO_DB_URL = "postgres://invalid.invalid:1/unit_tests_must_not_touch_a_db";

for (const name of [
  "DATABASE_URL_LOOM",
  "DATABASE_URL_DOMAIN",
  "TEST_DATABASE_URL_LOOM",
  "TEST_DATABASE_URL_DOMAIN",
])
  process.env[name] = UNIT_NO_DB_URL;
