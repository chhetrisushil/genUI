import { execSync } from "node:child_process";
import * as path from "node:path";

// Build the web app once before the suite — the server serves apps/web/dist as the
// single-origin SPA. (DB migrate+seed happens in boot-server.ts, which the
// Playwright webServer starts.)
export default function globalSetup(): void {
  const root = path.resolve(__dirname, "..");
  execSync("pnpm --filter @genui/web build", { cwd: root, stdio: "inherit" });
  // NOTE: the generated locale catalogues are written by e2e/boot-server.ts, not
  // here. globalSetup is not guaranteed to complete before the webServer boots, and
  // the server caches its locale listing — so a file written here could land after
  // the server had already decided which locales exist.
}
