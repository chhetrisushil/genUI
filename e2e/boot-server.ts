// e2e server entry: migrate + seed the test DBs (main.ts sanity-checks app.users +
// orders and exits without them), then boot the real server, which serves the built
// SPA from apps/web/dist. Env (offline, ports, DB URLs) is supplied by Playwright's
// webServer config. Playwright waits on /api/health and tears this down after.

import { migrateLoomDb, seedDomainDb } from "../apps/server/test/db";

async function main(): Promise<void> {
  const [loom, domain] = await Promise.all([migrateLoomDb(), seedDomainDb()]);
  await Promise.all([loom.end(), domain.end()]);
  // main.ts auto-runs on import (starts HTTP on GENUI_HTTP_PORT, serving the SPA).
  await import("../apps/server/app/main");
}

void main();
