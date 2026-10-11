import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { serverI18n } from "../i18n";
import { HTTP_PORT } from "../wiring";
import { createAuthoringStatic } from "./authoringStatic";
import { realInside, resolveInside } from "./containment";
import { CONTENT_TYPES } from "./contentTypes";
import { type RouteContext, createApiRouter } from "./routes";

// node:http server (the db-command-center-server pattern): /api/* to the
// router, everything else served from the built web app (apps/web/dist) with
// an index.html fallback for the SPA's hash routes.

const distDir = path.resolve(__dirname, "../../../web/dist");
const authoringDistDir = path.resolve(__dirname, "../../../authoring/dist");

/**
 * `/locales/*` — the catalogue files every client fetches at runtime.
 *
 * Served from repo-root `locales/` rather than from the built web app, because the
 * translation team ships these independently of our release: dropping `de.json` in
 * that directory is the entire deployment step for a new language. `index.json` is
 * the directory listing, so nothing has to hard-code which locales exist.
 *
 * Handled ahead of the SPA fallback deliberately — falling through would answer a
 * missing locale with index.html, and the client would try to JSON.parse it.
 * Returns true when it took the request.
 */
function serveLocales(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string
): boolean {
  if (!urlPath.startsWith("/locales/")) return false;
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" }).end();
    return true;
  }
  const name = urlPath.slice("/locales/".length);
  // The three error strings in this file stay English deliberately: they are
  // infrastructure responses (a malformed asset path, an unbuilt web app, a fatal
  // 500 raised outside the router) with no request locale in scope and no end user
  // reading them. Product copy is localized in routes.ts, where a locale exists.
  if (!name.endsWith(".json")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return true;
  }
  // Two shapes, matching the two things a caller wants:
  //
  //   /locales/de-DE.json            every namespace merged — what a PAGE loads,
  //                                  in one round trip, because a reader has one
  //                                  language and not one language per namespace
  //   /locales/de-DE/genui.json      one namespace, mirroring the file on disk
  //
  // An unknown locale gets an empty catalogue, not a 404: t() already falls back to
  // the English key, so a stale `?locale=` link renders in English instead of
  // logging a failed request on every page load.
  const stem = name.slice(0, -".json".length);
  const slash = stem.indexOf("/");
  const locale = slash === -1 ? stem : stem.slice(0, slash);
  const namespace = slash === -1 ? undefined : stem.slice(slash + 1);
  if (namespace?.includes("/") === true) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
    return true;
  }
  const body =
    locale === "index" && namespace === undefined
      ? JSON.stringify(serverI18n.manifest())
      : JSON.stringify(
          namespace === undefined
            ? serverI18n.catalog(locale)
            : serverI18n.namespaceCatalog(locale, namespace)
        );

  const etag = `"${crypto.createHash("sha1").update(body).digest("base64url")}"`;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { etag }).end();
    return true;
  }
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    // The LISTING must never be served stale: it is how a client learns a language
    // exists, so caching it hid a newly shipped locale from the picker for five
    // minutes, across reloads. It revalidates every time — cheap, because the ETag
    // turns the common case into a 304. A catalogue FILE is different: its contents
    // change rarely, and it is the most cacheable thing here.
    "cache-control": locale === "index" ? "no-cache" : "public, max-age=300, must-revalidate",
    etag,
    "content-length": Buffer.byteLength(body),
    // The distributable <genui-page> embed runs on a customer's origin and fetches
    // its catalogue from us, exactly as it already does for /api/public.
    "access-control-allow-origin": "*",
  });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

function serveStatic(res: http.ServerResponse, urlPath: string): void {
  // Public embed: /p/:token serves the chrome-less embed doc with a framing header
  // (CSP frame-ancestors — NOT X-Frame-Options — permits iframing into any host for
  // the MVP). The embed element reads the token from the path.
  if (urlPath.startsWith("/p/")) {
    fs.readFile(path.join(distDir, "embed.html"), (err, html) => {
      if (err) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: "web app not built (run pnpm --filter @genui/web build)" })
        );
        return;
      }
      res.writeHead(200, {
        "content-type": "text/html",
        "content-security-policy": "frame-ancestors *",
      });
      res.end(html);
    });
    return;
  }
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const filePath = resolveInside(distDir, rel);
  if (filePath === null) {
    res.writeHead(403).end();
    return;
  }
  // A symlink inside the dist must not lead outside it; a missing file (realpath rejects) falls
  // through to the SPA shell below, as before.
  realInside(distDir, filePath).then(
    (real) => (real === null ? res.writeHead(403).end() : sendFile(res, filePath)),
    () => sendFile(res, filePath)
  );
}

function sendFile(res: http.ServerResponse, filePath: string): void {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(distDir, "index.html"), (err2, html) => {
        if (err2) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error:
                "web app not built — use `pnpm dev` (Vite) or run `pnpm --filter @genui/web build`",
            })
          );
          return;
        }
        res.writeHead(200, { "content-type": "text/html" });
        res.end(html);
      });
      return;
    }
    res.writeHead(200, {
      "content-type": CONTENT_TYPES[path.extname(filePath)] ?? "application/octet-stream",
    });
    res.end(data);
  });
}

export function startHttpServer(ctx: RouteContext): http.Server {
  const route = createApiRouter(ctx);
  const serveAuthoring = createAuthoringStatic(authoringDistDir);
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const handled = await route(req, res);
        if (handled) return;
        const urlPath = (req.url ?? "/").split("?")[0];
        if (serveAuthoring(req, res, urlPath)) return;
        if (!serveLocales(req, res, urlPath)) serveStatic(res, urlPath);
      } catch (err) {
        console.error("[http] fatal:", err);
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
        }
        res.end(JSON.stringify({ error: "internal error" }));
      }
    })();
  });
  // Slowloris / stuck-socket bounds. The SSE route opts its own socket out of
  // idle timeouts (setTimeout(0)); these apply to normal request/response.
  server.requestTimeout = 60_000;
  server.headersTimeout = 30_000;
  server.keepAliveTimeout = 65_000;
  server.on("error", (err) => {
    console.error("[http] server error:", err);
    process.exit(1); // e.g. EADDRINUSE at boot — fail loudly rather than hang
  });
  server.listen(HTTP_PORT, () => {
    console.log(`[genui] API + web on http://localhost:${HTTP_PORT}`);
  });
  return server;
}
