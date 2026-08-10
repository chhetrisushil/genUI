import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { HTTP_PORT } from "../wiring";
import { type RouteContext, createApiRouter } from "./routes";

// node:http server (the db-command-center-server pattern): /api/* to the
// router, everything else served from the built web app (apps/web/dist) with
// an index.html fallback for the SPA's hash routes.

const distDir = path.resolve(__dirname, "../../../web/dist");
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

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
  const filePath = path.join(distDir, rel);
  if (!filePath.startsWith(distDir)) {
    res.writeHead(403).end();
    return;
  }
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
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const handled = await route(req, res);
        if (!handled) serveStatic(res, (req.url ?? "/").split("?")[0]);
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
