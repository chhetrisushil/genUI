// e2e server entry: migrate + seed the test DBs (main.ts sanity-checks app.users +
// orders and exits without them), then boot the real server, which serves the built
// SPA from apps/web/dist. Env (offline, ports, DB URLs) is supplied by Playwright's
// webServer config. Playwright waits on /api/health and tears this down after.

import { execSync } from "node:child_process";
import * as path from "node:path";
import { migrateLoomDb, seedDomainDb } from "../apps/server/test/db";

/**
 * Write the generated locale catalogues BEFORE the server can read the directory.
 *
 * This has to happen here rather than in globalSetup, which Playwright runs
 * alongside the webServer rather than strictly before it. The server caches its
 * locale LISTING for a rescan window, so booting first meant a locale the tests
 * then asked for was not yet offerable — and the suite failed or passed depending
 * on which side of that window a test landed on. Generating them as a boot
 * prerequisite, next to the DB migrate and seed, removes the race entirely.
 */
function writeGeneratedLocales(): void {
  execSync("pnpm i18n:pseudo", { cwd: path.resolve(__dirname, ".."), stdio: "inherit" });
}

async function main(): Promise<void> {
  writeGeneratedLocales();
  const [loom, domain] = await Promise.all([migrateLoomDb(), seedDomainDb()]);
  await Promise.all([loom.end(), domain.end()]);
  // main.ts auto-runs on import (starts HTTP on GENUI_HTTP_PORT, serving the SPA).
  await import("../apps/server/app/main");
}

void main();
