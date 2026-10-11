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
const get = (p: string, method = "GET"): Promise<Res> =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method }, (r) => {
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
  fs.writeFileSync(path.join(dist, "assets", "main-AbC123_-x.js"), "console.log(1)");
  fs.writeFileSync(path.join(dist, "assets", "main-AbC123_-x.css"), "a{}");
  fs.writeFileSync(path.join(dist, "assets", "main-AbC123_-x.js.map"), "{}");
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
    const js = await get("/authoring/assets/main-AbC123_-x.js");
    expect(js.status).toBe(200);
    expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(js.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    const css = await get("/authoring/assets/main-AbC123_-x.css");
    expect(css.headers["content-type"]).toBe("text/css; charset=utf-8");
    expect(css.headers["cache-control"]).toContain("immutable");
  });

  it("does not make an unhashed file immutable", async () => {
    fs.writeFileSync(path.join(dist, "assets", "plain.js"), "1");
    expect((await get("/authoring/assets/plain.js")).headers["cache-control"]).toBe("no-cache");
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
    const r = await get("/authoring/assets/missing-AbC123_-x.js");
    expect(r.status).toBe(404);
    expect(r.body).not.toContain("SHELL");
  });

  it("never serves source maps", async () => {
    expect((await get("/authoring/assets/main-AbC123_-x.js.map")).status).toBe(404);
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
      for (const u of ["/authoring/", "/authoring/assets/a-AbC123_-x.js", "/authoring/a/tok"]) {
        const r = await get(u);
        expect(r.status, u).toBe(404);
        expect(r.headers["content-type"]).toContain("text/html");
        expect(r.body).toContain("not built");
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
