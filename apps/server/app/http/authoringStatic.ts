import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import { CONTENT_TYPES } from "./contentTypes";

// The built authoring app (apps/authoring/dist), served by the main server under /authoring/.
//
// Same shape as the web app's static serving in server.ts (read the file per request, so a rebuild
// is picked up without a restart; no extra security headers beyond what that code sets), with the
// production requirements the web app's version never needed:
//   - the vite `base` is /authoring/, so every asset URL is emitted under the prefix and the app's
//     API / locale requests stay absolute and same-origin (/api, /locales) — no proxy, no CORS;
//   - hashed assets (`assets/name-<hash>.ext`) are immutable; every other file (index.html,
//     public.html) is `no-cache`, so a deploy is picked up on the next load;
//   - SPA fallback to index.html (or public.html for `/authoring/a/:token`, the login-free published
//     page) for extension-less app routes UNDER THE PREFIX ONLY; a missing file with an extension is
//     a plain 404, never an HTML document served as a script;
//   - a resolved path must stay inside the dist root (raw `..`, encoded `%2e%2e`, NUL, backslash);
//   - source maps are never served (the web app serves none either).

export const AUTHORING_PREFIX = "/authoring";

const TYPES: Record<string, string> = {
  ...CONTENT_TYPES,
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
};

const HASHED_ASSET = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

export type AuthoringHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string
) => boolean;

const NOT_BUILT_HTML =
  "<!doctype html><meta charset=utf-8><title>Authoring app not built</title>" +
  "<h1>404</h1><p>The authoring app is not built on this server " +
  "(run <code>pnpm --filter @genui/authoring build</code>).</p>";

/**
 * The handler for `/authoring` and `/authoring/*`; returns true when it took the request, false for
 * anything outside the prefix (which it never touches). Logs ONE warning at creation when the dist
 * is missing; requests then get a 404 page, and a dist built later is picked up without a restart.
 */
export function createAuthoringStatic(
  distDir: string,
  warn: (msg: string) => void = (m) => console.warn(m)
): AuthoringHandler {
  const root = path.resolve(distDir);
  if (!fs.existsSync(path.join(root, "index.html"))) {
    warn(
      `[genui] authoring app not built (${path.join(root, "index.html")} missing): ${AUTHORING_PREFIX}/ will answer 404 — run \`pnpm --filter @genui/authoring build\``
    );
  }

  const notFound = (res: http.ServerResponse, method: string | undefined): void => {
    res.writeHead(404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    res.end(method === "HEAD" ? undefined : NOT_BUILT_HTML);
  };

  return (req, res, urlPath) => {
    if (urlPath !== AUTHORING_PREFIX && !urlPath.startsWith(`${AUTHORING_PREFIX}/`)) return false;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" }).end();
      return true;
    }
    if (urlPath === AUTHORING_PREFIX) {
      res.writeHead(308, { location: `${AUTHORING_PREFIX}/` }).end();
      return true;
    }

    let rel: string;
    try {
      rel = decodeURIComponent(urlPath.slice(AUTHORING_PREFIX.length + 1));
    } catch {
      res.writeHead(400).end();
      return true;
    }
    if (rel.includes("\0") || rel.includes("\\")) {
      res.writeHead(400).end();
      return true;
    }
    const target = path.resolve(root, rel);
    if (target !== root && !target.startsWith(root + path.sep)) {
      res.writeHead(403).end();
      return true;
    }
    const relPosix = path.relative(root, target).split(path.sep).join("/");
    const ext = path.extname(relPosix);
    if (ext === ".map") {
      notFound(res, req.method);
      return true;
    }

    // `a/:token` is the login-free published page. Otherwise a file with an extension is an asset
    // (missing means 404); anything else is an app route and gets the shell.
    const isPublicPage = relPosix === "a" || relPosix.startsWith("a/");
    const wantsAsset = !isPublicPage && relPosix !== "" && ext !== "";
    const file = wantsAsset ? target : path.join(root, isPublicPage ? "public.html" : "index.html");

    fs.readFile(file, (err, data) => {
      if (err) {
        notFound(res, req.method);
        return;
      }
      const served = path.basename(file);
      res.writeHead(200, {
        "content-type": contentType(served),
        "content-length": data.length,
        "cache-control":
          wantsAsset && HASHED_ASSET.test(relPosix)
            ? "public, max-age=31536000, immutable"
            : "no-cache",
        "x-content-type-options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : data);
    });
    return true;
  };
}

function contentType(name: string): string {
  const base = TYPES[path.extname(name)] ?? "application/octet-stream";
  return /^(text\/|application\/json)/.test(base) ? `${base}; charset=utf-8` : base;
}
