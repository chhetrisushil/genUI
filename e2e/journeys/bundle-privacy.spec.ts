import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "@playwright/test";

// ── Providers never leave the server (spec §3.3, gap G3) ─────────────────────
// Neither the SPA bundle nor the distributable embed may contain provider CONTENT: a domain tool
// id, a Named reshaper key or a reshape script's source. The browser imports only loom-ui's
// browser-safe hydration entry, so no server plane ships. It deliberately does NOT grep field
// names (`executionGraph`, `toolName`, `scriptRef`, `expectedSchemaHash`, `__user`): loom-ui's
// schemas, loom's plugin-mcp types and genUI's own execution-plan panel legitimately spell them.
// Responses are guarded by the server's own response tests.

const DIST = path.resolve(__dirname, "../../apps/web/dist");

const bundles = (): string[] => {
  const out = [path.join(DIST, "genui-page.js")];
  const assets = path.join(DIST, "assets");
  for (const f of fs.readdirSync(assets)) if (f.endsWith(".js")) out.push(path.join(assets, f));
  return out;
};

const TOOL_ID =
  /\b(sales\.(summary|revenue_timeseries|revenue_by_region|top_products|forecast)|inventory\.(levels|timeseries)|products\.list|regions\.list)\b/;
const NAMED_RESHAPER = /\b(sales|inventory|products|regions)\.[a-z_]+\|[a-z_]+\b/;
const RESHAPE_SCRIPT = /input\.(items|rows|buckets)\b/;

const PROVIDER_CONTENT = [
  ["a domain tool id", TOOL_ID],
  ["a Named reshaper key", NAMED_RESHAPER],
  ["a reshape script's source", RESHAPE_SCRIPT],
] as const;

const expectNoProviderContent = (files: string[]): void => {
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    for (const [name, re] of PROVIDER_CONTENT) {
      const hit = re.exec(text);
      expect(hit, `${path.basename(file)} contains ${name}: ${hit?.[0]}`).toBeNull();
    }
  }
};

test("no browser bundle contains provider content, and none ships a wasm sandbox", () => {
  const files = bundles();
  expect(files.length).toBeGreaterThan(1);
  expectNoProviderContent(files);
  const wasm = fs.readdirSync(DIST, { recursive: true }).filter((f) => String(f).endsWith(".wasm"));
  expect(wasm).toEqual([]);
});

// ── G-I (6.3 Z): the authoring app's production bundle is scanned too ─────────────────────────────
// The spec above only covered `apps/web/dist`; `apps/authoring/dist` is a second browser artifact
// (the authoring console, the public page and the preview). `apps/authoring/scripts/assert-build.mjs`
// checks it at build time; this is the same content grep over the SAME built files, in the e2e job,
// so a provider leak fails here as well as in the build.
const AUTHORING_DIST = path.resolve(__dirname, "../../apps/authoring/dist");

test("the authoring app's production bundle contains no provider content and no wasm sandbox", () => {
  const js = (fs.readdirSync(AUTHORING_DIST, { recursive: true }) as string[])
    .filter((f) => String(f).endsWith(".js"))
    .map((f) => path.join(AUTHORING_DIST, String(f)));
  expect(js.length, "apps/authoring/dist holds no .js: was it built?").toBeGreaterThan(0);
  expectNoProviderContent(js);
  const wasm = fs
    .readdirSync(AUTHORING_DIST, { recursive: true })
    .filter((f) => String(f).endsWith(".wasm"));
  expect(wasm).toEqual([]);
});

// The scan itself is not vacuous: each content pattern fires on a sample of what it guards.
test("the provider-content patterns fire on a sample of each leak", () => {
  expect(TOOL_ID.test('call("sales.summary")')).toBe(true);
  expect(NAMED_RESHAPER.test("sales.summary|kpis")).toBe(true);
  expect(RESHAPE_SCRIPT.test("return input.rows.map(f)")).toBe(true);
});

// ── The distributable embed has a size ceiling and ships no zod ──────────────
// `genui-page.js` is dropped into third-party pages. It measured 313 kB before `@genui/shared`
// declared `"sideEffects": false` (which let the bundler drop the barrel's top-level zod
// schemas) and 228,216 bytes after, on 2026-10-01; the ceiling is that plus ~15%: headroom, not a
// license to grow. Zod is gone from the embed entirely, so that IS assertable: `ZodError` is a
// string zod always carries, and its return means a schema module is being pulled in again.
//
// 2026-10-11 (6.3 S0, loom-ui 7442532): 292,000 = 264,715 measured + ~10%. The pin bump took the
// embed from 228 kB to 333,443 B because `@loom-ui/renderer-lit/register` defines EVERY `lu-*`
// element, including chat, media, inputs and data-table, which no genUI blueprint kind draws.
// `lib/register-elements.ts` now registers only the eight elements genUI uses, which cut 68.7 kB
// (333,443 -> 264,715 B). What is left is needed: the renderer's DOM tree/reconcile core, the
// seven widgets above, `@loom/blueprint-runtime` + `projection-runtime` + `core` (CJS, so they are
// pulled in whole), `@loom-ui/hydration/client` (CJS, so it also drags in its chat source and
// `@loom-ui/core`'s chat/media/kind value modules, ~50 kB), the i18n runtime and Lit. The CJS
// barrels cannot be shaken from genUI; fixing that is a loom-ui packaging change (ESM output).
//
// 2026-10-12 (ESM packaging, loom 0566dee1 #574 + loom-ui #82): 210,000 = 191,226 measured + ~10%.
// loom and loom-ui now publish ESM builds of the browser-reachable packages, so the bundler
// tree-shakes the barrels it used to inline whole (264,715 -> 191,226 B, -27.8%). The comment above
// describes the CJS-era state it replaces. `src/bundle-single-copy.test.ts` (apps/web) guards that
// the bundle never regresses to a CommonJS or duplicated copy of those packages.
const EMBED_CEILING_BYTES = 210 * 1000;

test("the distributable embed bundle stays under its size ceiling", () => {
  const size = fs.statSync(path.join(DIST, "genui-page.js")).size;
  expect(size, `genui-page.js is ${size} bytes`).toBeLessThan(EMBED_CEILING_BYTES);
});

test("the distributable embed bundle contains no zod", () => {
  const text = fs.readFileSync(path.join(DIST, "genui-page.js"), "utf8");
  expect(text.includes("ZodError"), "genui-page.js contains zod (ZodError)").toBe(false);
});
