import { execSync } from "node:child_process";
import * as path from "node:path";

// Build the web app once before the suite — the server serves apps/web/dist as the
// single-origin SPA — and the authoring app, which boot-server.ts serves from
// apps/authoring/dist on its own origin (its build also asserts the bundle is browser-clean).
//
// Nothing locale-related happens here. Both generated catalogues are written by
// e2e/boot-server.ts, because globalSetup is not guaranteed to complete before the
// webServer boots and the server caches its locale listing — a file written here
// could land after the server had already decided which locales exist.
export default function globalSetup(): void {
  const root = path.resolve(__dirname, "..");
  execSync("pnpm --filter @genui/web build", { cwd: root, stdio: "inherit" });
  execSync("pnpm --filter @genui/authoring build", { cwd: root, stdio: "inherit" });
}
