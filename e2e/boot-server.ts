// e2e server entry: migrate + seed the test DBs (main.ts sanity-checks app.users +
// orders and exits without them), then boot the real server, which serves the built
// SPA from apps/web/dist. Env (offline, ports, DB URLs) is supplied by Playwright's
// webServer config. Playwright waits on /api/health and tears this down after.

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { migrateLoomDb, seedDomainDb } from "../apps/server/test/db";

/**
 * A stand-in catalogue for the DYNAMIC-content journey.
 *
 * `zz` is not an assigned language code, so it can never collide with a real
 * catalogue someone ships. The keys are the titles and measure names the OFFLINE
 * composer deterministically produces — which is what lets the journey assert that
 * GENERATED text (not chrome) came back translated, without a live model.
 *
 * Values are prefixed `[human]` so the journey can tell the TIERS apart: the
 * offline model stands in for a machine translation and prefixes `[zz]`, so a
 * string carrying `[human]` can only have come from this file — which is what makes
 * the catalogue-beats-cache precedence assertable end to end.
 *
 * Deliberately partial. The titles left out are the ones that prove the machine
 * tier fills the gaps rather than the page falling back to English.
 */
const CONTENT_LOCALE = {
  "Sales & Inventory Overview": "[human] Verkaufs- und Bestandsübersicht",
  "Revenue (30d)": "[human] Umsatz (30T)",
  "Revenue by region (30d)": "[human] Umsatz nach Region (30T)",
  Revenue: "[human] Umsatz",
  Product: "[human] Produkt",
};

/**
 * A minimal Arabic catalogue, so the RTL journey has a real right-to-left locale.
 *
 * It has to exist for the test to mean anything. `<html dir>` follows the
 * language the page is actually RENDERED in, not the one the reader asked for:
 * with no Arabic catalogue the chrome would be English, and English text inside
 * a mirrored layout reads worse than English text laid out normally. So RTL is
 * something a locale earns by having words, and this file is those words.
 */
const ARABIC = {
  "Your workspaces": "مساحات العمل",
  Publish: "نشر",
  Generate: "إنشاء",
  Language: "اللغة",
};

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
  const root = path.resolve(__dirname, "..");
  execSync("pnpm i18n:pseudo", { cwd: root, stdio: "inherit" });
  for (const [locale, catalog] of [
    ["zz", CONTENT_LOCALE],
    ["ar", ARABIC],
  ] as const) {
    fs.mkdirSync(path.join(root, "locales", locale), { recursive: true });
    fs.writeFileSync(
      path.join(root, "locales", locale, "genui.json"),
      `${JSON.stringify(catalog, null, 2)}\n`,
      "utf8"
    );
  }
}

async function main(): Promise<void> {
  writeGeneratedLocales();
  const [loom, domain] = await Promise.all([migrateLoomDb(), seedDomainDb()]);
  await Promise.all([loom.end(), domain.end()]);
  // main.ts auto-runs on import (starts HTTP on GENUI_HTTP_PORT, serving the SPA).
  await import("../apps/server/app/main");
}

void main();
