// e2e server entry: migrate + seed the test DBs (main.ts sanity-checks app.users +
// orders and exits without them), then boot the real server, which serves the built
// SPA from apps/web/dist. Env (offline, ports, DB URLs) is supplied by Playwright's
// webServer config. Playwright waits on /api/health and tears this down after.

import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { migrateDashboards } from "../apps/server/app/store/migrations/2026-09-23-dashboards-experience";
import { migrateLoomDb, seedDomainDb } from "../apps/server/test/db";

/**
 * A stand-in catalogue for the DYNAMIC-content journey.
 *
 * `zz` is not an assigned language code, so it can never collide with a real
 * catalogue someone ships. The keys are the titles and measure names the OFFLINE
 * composer deterministically produces — which is what lets the journey assert that
 * GENERATED text (not chrome) came back translated, without a live model.
 *
 * Values are prefixed `[human]` so the journey can tell the TIERS apart: a string
 * carrying `[human]` can only have come from this file.
 *
 * ── Both lookup paths, on purpose ────────────────────────────────────────────
 *
 * Resolution tries the MINTED KEY first and the English text second, and this
 * fixture deliberately uses each for different strings so one page exercises
 * both. That split is not decoration: the spec handed translators
 * `widget.revenue_30d` while the renderer looked up "Revenue (30d)", and every
 * fixture being English-keyed is exactly why the suite stayed green through it.
 *
 * ── Deliberately partial ─────────────────────────────────────────────────────
 *
 * The strings left out are the ones that prove an untranslated string falls back
 * to its own English rather than going blank. Adding them all would make the
 * fixture prove less.
 */
const CONTENT_LOCALE = {
  // Keyed by ENGLISH TEXT — the scheme already shipped, and still supported.
  "Sales & Inventory Overview": "[human] Verkaufs- und Bestandsübersicht",
  "Revenue (30d)": "[human] Umsatz (30T)",
  "Revenue by region (30d)": "[human] Umsatz nach Region (30T)",
  Revenue: "[human] Umsatz",
  Product: "[human] Produkt",

  // Keyed by MINTED KEY — what `i18n:spec` hands a translator, and what a
  // returned locale file is keyed by. Column headers, which reach the catalogue
  // only through a hydrating extraction.
  "data.sku": "[human] Artikelnummer",
  "data.warehouse": "[human] Lager",
  "data.qty": "[human] Menge",
  "data.reorder_at": "[human] Nachbestellen bei",

  // Left untranslated on purpose: "Category", "Units", "Stockout risk" and the
  // rest must come back as their own English.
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

/**
 * The authoring app, on its own origin (slice 6.2 / A5).
 *
 * `apps/authoring` is a separate deployable from the studio (its own Vite build, its own entries:
 * the editor at `/` and the chrome-less published page at `/a/:token`), and the real server serves
 * only `apps/web/dist`. So the e2e boot serves `apps/authoring/dist` here and forwards `/api/*` and
 * `/locales/*` to the real server, which keeps the authoring app same-origin with its API exactly as
 * the Vite dev proxy does. Static files are read per request, so the order against globalSetup's
 * authoring build does not matter. Bound to the host the client dials (127.0.0.1).
 */
function startAuthoringServer(): void {
  const port = Number(process.env.E2E_AUTHORING_PORT ?? 18789);
  const upstream = Number(process.env.GENUI_HTTP_PORT ?? 18787);
  const dist = path.resolve(__dirname, "../apps/authoring/dist");
  const types: Record<string, string> = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
  };
  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const pathname = url.split("?")[0] ?? "/";
    if (pathname.startsWith("/api/") || pathname.startsWith("/locales/")) {
      const up = http.request(
        { host: "127.0.0.1", port: upstream, path: url, method: req.method, headers: req.headers },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        }
      );
      up.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unavailable" }));
      });
      req.pipe(up);
      return;
    }
    // /a/:token is the chrome-less published page; everything else is the editor shell.
    const rel = pathname.startsWith("/a/")
      ? "public.html"
      : pathname === "/"
        ? "index.html"
        : pathname.replace(/^\/+/, "");
    const file = path.join(dist, rel);
    if (!file.startsWith(dist)) {
      res.writeHead(403).end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "authoring app not built" }));
        return;
      }
      res.writeHead(200, {
        "content-type": types[path.extname(file)] ?? "application/octet-stream",
      });
      res.end(data);
    });
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`[e2e] authoring app on http://127.0.0.1:${port} -> API :${upstream}`);
  });
}

async function main(): Promise<void> {
  startAuthoringServer();
  writeGeneratedLocales();
  const [loom, domain] = await Promise.all([migrateLoomDb(), seedDomainDb()]);
  // The server refuses to start on an unconverted dashboard checkpoint (6.3 D1b boot guard), and
  // this e2e database is the shared dev/test one: anything an earlier run left unconverted is
  // converted here, by the very migration the guard's message tells an operator to run. A row the
  // migration cannot convert is NOT hidden - the guard then refuses, loudly, and the run fails.
  const converted = await migrateDashboards(loom, { dryRun: false });
  if (converted.converted > 0)
    console.log(`[e2e] converted ${converted.converted} leftover legacy checkpoint(s) before boot`);
  await Promise.all([loom.end(), domain.end()]);
  // main.ts auto-runs on import (starts HTTP on GENUI_HTTP_PORT, serving the SPA).
  await import("../apps/server/app/main");
}

void main();
