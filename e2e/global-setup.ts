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
 * The values are marked so a failure reads unambiguously: chrome stays English in
 * this locale (there is no chrome in the file), and anything prefixed [zz] can only
 * have come through the content-projection path.
 */
const CONTENT_LOCALE = {
  "Sales & Inventory Overview": "[zz] Verkaufs- und Bestandsübersicht",
  "Revenue (30d)": "[zz] Umsatz (30T)",
  "Revenue by region (30d)": "[zz] Umsatz nach Region (30T)",
  "Top products (30d)": "[zz] Top-Produkte (30T)",
  "Stockout risk": "[zz] Lagerbestandsrisiko",
  Revenue: "[zz] Umsatz",
  Orders: "[zz] Bestellungen",
  "Gross revenue": "[zz] Bruttoumsatz",
  Product: "[zz] Produkt",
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
