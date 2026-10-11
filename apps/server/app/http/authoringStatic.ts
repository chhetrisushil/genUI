import * as crypto from "node:crypto";
import * as fs from "node:fs";
import type * as http from "node:http";
import * as path from "node:path";
import { realInside, resolveInside } from "./containment";
import { CONTENT_TYPES } from "./contentTypes";

// The built authoring app (apps/authoring/dist), served by the main server under /authoring/.
//
// Same shape as the web app's static serving in server.ts (read the file per request, so a rebuild
// is picked up without a restart), with the
// production requirements the web app's version never needed:
//   - the vite `base` is /authoring/, so every asset URL is emitted under the prefix and the app's
//     API / locale requests stay absolute and same-origin (/api, /locales) — no proxy, no CORS;
//   - hashed assets (`assets/name-<hash>.ext`) are immutable; every other file (index.html,
//     public.html) is `no-cache`, so a deploy is picked up on the next load;
//   - SPA fallback to index.html (or public.html for `/authoring/a/:token`, the login-free published
//     page) for extension-less app routes UNDER THE PREFIX ONLY; a missing file with an extension is
//     a plain 404, never an HTML document served as a script;
//   - a resolved path must stay inside the dist root (raw `..`, encoded `%2e%2e`, NUL, backslash);
//   - source maps and dotfiles (`.env`, `.vite/manifest.json`) are never served; a symlink that
//     resolves outside the dist is a 404;
//   - HTML carries a CSP (frame-ancestors 'none'), X-Frame-Options and Referrer-Policy; no-cache
//     responses carry an ETag and answer If-None-Match with 304.

export const AUTHORING_PREFIX = "/authoring";

const TYPES: Record<string, string> = {
  ...CONTENT_TYPES,
  ".woff": "font/woff",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
};

// Rollup/vite emit an 8-character content hash (`name-AbC123_x.js`). Pinned to exactly 8 so an
// ordinary hyphenated name (`my-component.js`) is not mistaken for a hashed, immutable asset.
const HASHED_ASSET = /^assets\/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

// HTML responses are never frameable and send no referrer: the published page carries a capability
// token in its path. The CSP matches what the built app needs (no inline script; one inline style,
// lit's style tags / adoptedStyleSheets; a data: favicon).
/** If-None-Match: a comma list of (possibly weak) validators, or `*` (weak comparison, RFC 9110 13.1.2). */
export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(",") : header;
  const bare = (t: string) => t.trim().replace(/^W\//, "");
  return raw.split(",").some((t) => t.trim() === "*" || bare(t) === bare(etag));
}

const HTML_HEADERS = {
  "content-security-policy":
    "frame-ancestors 'none'; default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;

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

  const indexPath = path.join(root, "index.html");
  const plain404 = (res: http.ServerResponse, method: string | undefined): void => {
    res.writeHead(404, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.end(method === "HEAD" ? undefined : "Not found");
  };
  // The "not built" page only when there is no index.html at all; a missing file on a built dist is
  // a plain 404.
  const notFound = (res: http.ServerResponse, method: string | undefined): void => {
    if (fs.existsSync(indexPath)) {
      plain404(res, method);
      return;
    }
    res.writeHead(404, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
      ...HTML_HEADERS,
    });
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
    const target = resolveInside(root, rel);
    if (target === null) {
      res.writeHead(403).end();
      return true;
    }
    const relPosix = path.relative(root, target).split(path.sep).join("/");
    const ext = path.extname(relPosix);
    // Dotfiles (.env, .vite/manifest.json, .npmrc.bak) are never served, at any depth.
    if (ext === ".map" || relPosix.split("/").some((seg) => seg.startsWith("."))) {
      notFound(res, req.method);
      return true;
    }

    // `a/:token` is the login-free published page. Otherwise a file with an extension is an asset
    // (missing means 404); anything else is an app route and gets the shell.
    const isPublicPage = relPosix === "a" || relPosix.startsWith("a/");
    const wantsAsset = !isPublicPage && relPosix !== "" && ext !== "";
    const file = wantsAsset ? target : path.join(root, isPublicPage ? "public.html" : "index.html");

    void (async () => {
      let data: Buffer;
      try {
        // realpath the root per request too, so a dist that appears (or is swapped) later is judged
        // against where it really is; a symlink resolving outside it is a 404.
        const real = await realInside(root, file);
        if (real === null) return notFound(res, req.method);
        data = await fs.promises.readFile(real);
      } catch {
        return notFound(res, req.method);
      }
      const served = path.basename(file);
      const immutable = wantsAsset && HASHED_ASSET.test(relPosix);
      const headers: http.OutgoingHttpHeaders = {
        "content-type": contentType(served),
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        "x-content-type-options": "nosniff",
      };
      if (served.endsWith(".html")) Object.assign(headers, HTML_HEADERS);
      if (!immutable) {
        const etag = `"${crypto.createHash("sha1").update(data).digest("base64url")}"`;
        headers.etag = etag;
        if (etagMatches(req.headers["if-none-match"], etag)) {
          res.writeHead(304, headers).end();
          return;
        }
      }
      headers["content-length"] = data.length;
      res.writeHead(200, headers);
      res.end(req.method === "HEAD" ? undefined : data);
    })();
    return true;
  };
}

function contentType(name: string): string {
  const base = TYPES[path.extname(name)] ?? "application/octet-stream";
  return /^(text\/|application\/json)/.test(base) ? `${base}; charset=utf-8` : base;
}
