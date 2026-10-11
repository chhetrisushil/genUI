import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthoringStatic } from "./authoringStatic";

// The authoring app's production serving. A real node:http server on 127.0.0.1 around the handler,
// over a throwaway dist; requests go through http.request so `..` and %2e%2e reach the handler RAW
// (fetch would normalize the former away and test nothing).

let tmp: string;
let dist: string;
let server: http.Server;
let port: number;
const warnings: string[] = [];
const OUTSIDE = (): string => path.join(tmp, "secret.env");

interface Res {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}
const get = (p: string, method = "GET", headers: http.OutgoingHttpHeaders = {}): Promise<Res> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (r) => {
      let body = "";
      r.setEncoding("utf8");
      r.on("data", (c) => (body += c));
      r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });

const listen = (handler: ReturnType<typeof createAuthoringStatic>): Promise<http.Server> =>
  new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      if (!handler(req, res, urlPath)) {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("outside");
      }
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "authoring-static-"));
  dist = path.join(tmp, "dist");
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html>SHELL");
  fs.writeFileSync(path.join(dist, "public.html"), "<!doctype html>PUBLIC");
  fs.writeFileSync(path.join(dist, "assets", "main-AbC123_x.js"), "console.log(1)");
  fs.writeFileSync(path.join(dist, "assets", "main-AbC123_x.css"), "a{}");
  fs.writeFileSync(path.join(dist, "assets", "main-AbC123_x.js.map"), "{}");
  fs.writeFileSync(OUTSIDE(), "SECRET=1");
  server = await listen(createAuthoringStatic(dist, (m) => warnings.push(m)));
  port = (server.address() as { port: number }).port;
});

afterAll(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("authoring static serving", () => {
  it("serves index.html with no-cache and an html content type", async () => {
    for (const p of ["/authoring/", "/authoring/index.html"]) {
      const r = await get(p);
      expect(r.status).toBe(200);
      expect(r.body).toBe("<!doctype html>SHELL");
      expect(r.headers["cache-control"]).toBe("no-cache");
      expect(r.headers["content-type"]).toBe("text/html; charset=utf-8");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
    }
  });

  it("serves a hashed asset immutable, with the right content type", async () => {
    const js = await get("/authoring/assets/main-AbC123_x.js");
    expect(js.status).toBe(200);
    expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    const css = await get("/authoring/assets/main-AbC123_x.css");
    expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(css.headers["cache-control"]).toContain("immutable");
  });

  it("does not make an unhashed file immutable", async () => {
    fs.writeFileSync(path.join(dist, "assets", "plain.js"), "1");
    expect((await get("/authoring/assets/plain.js")).headers["cache-control"]).toBe("no-cache");
    // a hyphenated name whose tail is not an 8-char hash
    fs.writeFileSync(path.join(dist, "assets", "my-component.js"), "1");
    fs.writeFileSync(path.join(dist, "assets", "my-comp.js"), "1");
    for (const f of ["my-component.js", "my-comp.js"]) {
      expect((await get(`/authoring/assets/${f}`)).headers["cache-control"], f).toBe("no-cache");
    }
  });

  it("sends a CSP, X-Frame-Options and Referrer-Policy on every HTML response", async () => {
    const csp =
      "frame-ancestors 'none'; default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; object-src 'none'";
    for (const p of [
      "/authoring/",
      "/authoring/index.html",
      "/authoring/blueprints/b1", // SPA fallback
      "/authoring/a/tok_123", // public.html: same policy, not embeddable
    ]) {
      const r = await get(p);
      expect(r.status, p).toBe(200);
      expect(r.headers["content-security-policy"], p).toBe(csp);
      expect(r.headers["x-frame-options"], p).toBe("DENY");
      expect(r.headers["referrer-policy"], p).toBe("no-referrer");
    }
    // a script is not a document: no framing headers needed there
    expect(
      (await get("/authoring/assets/main-AbC123_x.js")).headers["x-frame-options"]
    ).toBeUndefined();
  });

  it("refuses dotfiles at any depth with a 404", async () => {
    fs.mkdirSync(path.join(dist, ".vite"), { recursive: true });
    fs.writeFileSync(path.join(dist, ".vite", "manifest.json"), "MANIFEST");
    fs.writeFileSync(path.join(dist, ".env.local"), "SECRET=1");
    fs.writeFileSync(path.join(dist, ".npmrc.bak"), "SECRET=1");
    fs.mkdirSync(path.join(dist, "a", ".hidden"), { recursive: true });
    fs.writeFileSync(path.join(dist, "a", ".hidden", "x.js"), "SECRET=1");
    for (const p of [
      "/authoring/.env.local",
      "/authoring/.vite/manifest.json",
      "/authoring/.npmrc.bak",
      "/authoring/a/.hidden/x.js",
      "/authoring/assets/.hidden",
    ]) {
      const r = await get(p);
      expect(r.status, p).toBe(404);
      expect(r.body, p).not.toContain("SECRET");
      expect(r.body, p).not.toContain("MANIFEST");
    }
  });

  it("answers 404 for a symlink (file or directory) that resolves outside the dist", async () => {
    fs.symlinkSync(OUTSIDE(), path.join(dist, "assets", "link.txt"));
    const outDir = path.join(tmp, "outdir");
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "x.txt"), "SECRET=1");
    fs.symlinkSync(outDir, path.join(dist, "linkdir"));
    for (const p of ["/authoring/assets/link.txt", "/authoring/linkdir/x.txt"]) {
      const r = await get(p);
      expect(r.status, p).toBe(404);
      expect(r.body, p).not.toContain("SECRET");
    }
    // a symlink that stays inside is fine
    fs.symlinkSync(path.join(dist, "assets", "plain.js"), path.join(dist, "assets", "inside.js"));
    expect((await get("/authoring/assets/inside.js")).status).toBe(200);
  });

  it("revalidates no-cache responses with an ETag (304 on If-None-Match)", async () => {
    const first = await get("/authoring/");
    const etag = first.headers.etag;
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    const again = await get("/authoring/", "GET", { "if-none-match": etag as string });
    expect(again.status).toBe(304);
    expect(again.body).toBe("");
    expect(again.headers.etag).toBe(etag);
    const stale = await get("/authoring/", "GET", { "if-none-match": '"other"' });
    expect(stale.status).toBe(200);
    // weak validators, a comma list and `*` match too (RFC 9110 weak comparison)
    for (const inm of [`W/${etag}`, `"other", ${etag}`, "*"])
      expect((await get("/authoring/", "GET", { "if-none-match": inm })).status, inm).toBe(304);
    // the immutable hashed asset needs no validator
    expect((await get("/authoring/assets/main-AbC123_x.js")).headers.etag).toBeUndefined();
  });

  it("falls back to the shell for an app route, and to public.html for /a/:token", async () => {
    const route = await get("/authoring/blueprints/b1");
    expect(route.status).toBe(200);
    expect(route.body).toContain("SHELL");
    expect(route.headers["cache-control"]).toBe("no-cache");
    const pub = await get("/authoring/a/tok_123?locale=zz");
    expect(pub.status).toBe(200);
    expect(pub.body).toContain("PUBLIC");
  });

  it("answers a missing file (with an extension) with 404, not the shell", async () => {
    const r = await get("/authoring/assets/missing-AbC123_x.js");
    expect(r.status).toBe(404);
    expect(r.body).not.toContain("SHELL");
    // a built dist gets a plain 404, not the "not built" page
    expect(r.body).not.toContain("not built");
    expect(r.headers["content-type"]).toContain("text/plain");
  });

  it("never serves source maps", async () => {
    expect((await get("/authoring/assets/main-AbC123_x.js.map")).status).toBe(404);
  });

  it("refuses directory traversal, raw and encoded", async () => {
    for (const p of [
      "/authoring/../secret.env",
      "/authoring/../.env",
      "/authoring/%2e%2e/secret.env",
      "/authoring/%2E%2E/%2e%2e/etc/passwd",
      "/authoring/assets/../../secret.env",
      "/authoring/..%2fsecret.env",
      "/authoring/%2e%2e%5csecret.env",
      "/authoring/a%00.html",
    ]) {
      const r = await get(p);
      expect([400, 403], p).toContain(r.status);
      expect(r.body, p).not.toContain("SECRET");
    }
    // a sibling directory sharing the dist name as a prefix must not pass a startsWith check
    fs.mkdirSync(`${dist}-evil`, { recursive: true });
    fs.writeFileSync(path.join(`${dist}-evil`, "x.txt"), "EVIL");
    const r = await get(`/authoring/..%2f${path.basename(dist)}-evil/x.txt`);
    expect(r.status).toBe(403);
    expect(r.body).not.toContain("EVIL");
  });

  it("redirects the bare prefix, accepts HEAD, refuses other methods", async () => {
    const bare = await get("/authoring");
    expect(bare.status).toBe(308);
    expect(bare.headers.location).toBe("/authoring/");
    const head = await get("/authoring/", "HEAD");
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect((await get("/authoring/", "POST")).status).toBe(405);
  });

  it("does not touch anything outside the prefix", async () => {
    for (const p of [
      "/",
      "/api/health",
      "/authoringx",
      "/a/tok",
      "/locales/en.json",
      "/assets/x.js",
    ]) {
      const r = await get(p);
      expect(r.body, p).toBe("outside");
    }
  });
});

describe("authoring static serving with no dist", () => {
  it("warns once at creation, answers 404 with a page, and does not crash", async () => {
    const warns: string[] = [];
    const missing = path.join(tmp, "nope");
    const s = await listen(createAuthoringStatic(missing, (m) => warns.push(m)));
    const p = (s.address() as { port: number }).port;
    const saved = port;
    port = p;
    try {
      for (const u of ["/authoring/", "/authoring/assets/a-AbC123_x.js", "/authoring/a/tok"]) {
        const r = await get(u);
        expect(r.status, u).toBe(404);
        expect(r.headers["content-type"]).toContain("text/html");
        expect(r.body).toContain("not built");
        expect(r.headers["content-security-policy"], u).toContain("frame-ancestors 'none'");
        expect(r.headers["x-frame-options"], u).toBe("DENY");
      }
      expect((await get("/api/health")).body).toBe("outside");
      expect(warns).toHaveLength(1);
      expect(warns[0]).toMatch(/authoring app not built/);
    } finally {
      port = saved;
      s.close();
    }
  });

  it("does not warn when the dist exists", () => {
    expect(warnings).toEqual([]);
  });
});
