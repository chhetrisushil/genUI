import { execSync } from "node:child_process";
import * as path from "node:path";

// Build the web app once before the suite — the server serves apps/web/dist as the
// single-origin SPA.
//
// Nothing locale-related happens here. Both generated catalogues are written by
// e2e/boot-server.ts, because globalSetup is not guaranteed to complete before the
// webServer boots and the server caches its locale listing — a file written here
// could land after the server had already decided which locales exist.
export default function globalSetup(): void {
  const root = path.resolve(__dirname, "..");
  execSync("pnpm --filter @genui/web build", { cwd: root, stdio: "inherit" });
}
