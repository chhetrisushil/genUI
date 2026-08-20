import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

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

// Build the web app once before the suite — the server serves apps/web/dist as the
// single-origin SPA. (DB migrate+seed happens in boot-server.ts, which the
// Playwright webServer starts.)
export default function globalSetup(): void {
  const root = path.resolve(__dirname, "..");
  execSync("pnpm --filter @genui/web build", { cwd: root, stdio: "inherit" });
  // NOTE: the PSEUDO-locale is written by e2e/boot-server.ts, not here —
  // globalSetup is not guaranteed to complete before the webServer boots.
  fs.writeFileSync(
    path.join(root, "locales", "zz.json"),
    `${JSON.stringify(CONTENT_LOCALE, null, 2)}\n`,
    "utf8"
  );
}
