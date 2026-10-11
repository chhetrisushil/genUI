import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── Guard (6.3 D1a): the wire contract no longer carries the legacy layout projection ─────────
//
// A dashboard response is the compiled wire (blueprint + inventory + dashboard) and nothing else.
// This scans, by AST (comments and strings are not code):
//   1. `packages/shared/src/api.ts`: no interface / type-literal member named `layout`, `manifest`,
//      `publicLayout` or `privateManifest`; no import or export of `PublicLayoutSchema` / `LayoutOp`.
//   2. `app/http/routes.ts` and `app/services/translate.ts`: no `layout` property, access or
//      binding, no `compatLayout` / `localizeLayout` identifier, and `services/legacyWire.ts` gone.
//   3. (D1b) every other channel that builds a response from a checkpoint - `http/sse.ts`,
//      `http/authoringRoutes.ts`, `mcp/`, `surface/`, `slack/`, `codegen/`, and the services that
//      shape those responses (`services/dashboards.ts`, `services/experience.ts`,
//      `services/codegen.ts`, `services/experiments.ts`) - is scanned WHOLE with the same rule. Whole
//      files, not just their exported response shapes: since the server stopped reading the columns
//      none of them has a legitimate `layout`/`manifest` access, so the stricter scan costs nothing.
//      The itests cover the same ground over real responses (`test/noLayout.ts`).
// The itests assert the same over real responses (`test/noLayout.ts`); this half fails at unit
// time, before a server is booted. Each rule has a negative case, so the scan cannot pass vacuously.

const LEGACY = new Set(["layout", "manifest", "publicLayout", "privateManifest"]);
const BANNED = new Set(["PublicLayoutSchema", "LayoutOp", "compatLayout", "localizeLayout"]);

const nameText = (n: ts.PropertyName): string | undefined =>
  ts.isIdentifier(n) || ts.isStringLiteralLike(n) ? n.text : undefined;

/** Members of a type declaration (interface or type literal) naming a legacy key, and banned names. */
function wireTypeLeaks(source: string): string[] {
  const sf = ts.createSourceFile("api.ts", source, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const at = (n: ts.Node, what: string) =>
    out.push(`line ${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${what}`);
  const visit = (n: ts.Node): void => {
    if (ts.isPropertySignature(n) || ts.isMethodSignature(n)) {
      const k = nameText(n.name);
      if (k !== undefined && LEGACY.has(k)) at(n, `type member \`${k}\``);
    } else if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) {
      if (BANNED.has((n.propertyName ?? n.name).text))
        at(n, `names ${(n.propertyName ?? n.name).text}`);
    } else if (
      (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) &&
      BANNED.has(n.name.text)
    ) {
      at(n, `declares ${n.name.text}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Code that reads, writes or binds a `layout`, or names a banned helper. */
function serverLayoutUses(source: string): string[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const at = (n: ts.Node, what: string) =>
    out.push(`line ${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}: ${what}`);
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && LEGACY.has(n.name.text)) at(n, `reads .${n.name.text}`);
    else if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      LEGACY.has(n.argumentExpression.text)
    )
      at(n, `reads ["${n.argumentExpression.text}"]`);
    else if (
      (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
      LEGACY.has(nameText(n.name) ?? "")
    )
      at(n, `sets \`${nameText(n.name)}\``);
    else if (ts.isBindingElement(n)) {
      const prop = n.propertyName
        ? ts.isIdentifier(n.propertyName) || ts.isStringLiteralLike(n.propertyName)
          ? n.propertyName.text
          : undefined
        : ts.isIdentifier(n.name)
          ? n.name.text
          : undefined;
      if (prop !== undefined && LEGACY.has(prop)) at(n, `destructures \`${prop}\``);
    } else if (ts.isIdentifier(n) && BANNED.has(n.text)) at(n, `names ${n.text}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const here = __dirname;
const serverRoot = path.resolve(here, "../..");
const repoRoot = path.resolve(serverRoot, "../..");
const read = (p: string) => fs.readFileSync(p, "utf8");

describe("the wire contract carries no legacy layout (6.3 D1a)", () => {
  it("api.ts declares no layout/manifest member and no PublicLayoutSchema / LayoutOp", () => {
    const file = path.join(repoRoot, "packages/shared/src/api.ts");
    expect(read(file).length).toBeGreaterThan(5000); // reading the real file
    expect(wireTypeLeaks(read(file))).toEqual([]);
  });

  it.each(["app/http/routes.ts", "app/services/translate.ts"])(
    "%s has no layout property / access / binding",
    (rel) => {
      const src = read(path.join(serverRoot, rel));
      expect(src.length).toBeGreaterThan(2000);
      expect(serverLayoutUses(src)).toEqual([]);
    }
  );

  /** Every non-test `.ts` under a directory of `app/`. */
  const walk = (rel: string, out: string[] = []): string[] => {
    for (const e of fs.readdirSync(path.join(serverRoot, rel), { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(r, out);
      else if (
        r.endsWith(".ts") &&
        !/\.(test|itest)\.ts$/.test(r) &&
        !r.endsWith(".test-support.ts")
      )
        out.push(r);
    }
    return out;
  };
  const CHANNEL_FILES = [
    "app/http/sse.ts",
    "app/http/authoringRoutes.ts",
    "app/services/dashboards.ts",
    "app/services/experience.ts",
    "app/services/codegen.ts",
    "app/services/experiments.ts",
  ];
  const CHANNEL_DIRS = ["app/mcp", "app/surface", "app/slack", "app/codegen"];
  const channelFiles = [...CHANNEL_FILES, ...CHANNEL_DIRS.flatMap((d) => walk(d))];

  it("the channel files (sse, authoring routes, mcp/, surface/, slack/, codegen/, the dashboard services) have no layout property / access / binding", () => {
    // Not vacuous: the list resolves to real, sizeable files across every named directory.
    expect(channelFiles.length).toBeGreaterThan(20);
    for (const d of CHANNEL_DIRS)
      expect(
        channelFiles.some((f) => f.startsWith(`${d}/`)),
        d
      ).toBe(true);
    const leaks: Record<string, string[]> = {};
    for (const rel of channelFiles) {
      const file = path.join(serverRoot, rel);
      expect(fs.existsSync(file), `${rel} exists`).toBe(true);
      const found = serverLayoutUses(read(file));
      if (found.length > 0) leaks[rel] = found;
    }
    expect(leaks).toEqual({});
  });

  it("services/legacyWire.ts (the compat-field producer) is gone", () => {
    expect(fs.existsSync(path.join(serverRoot, "app/services/legacyWire.ts"))).toBe(false);
  });

  describe("fires on each violation (negative cases)", () => {
    it.each([
      ["a layout member on a DTO", "interface D { layout: X; }"],
      ["an optional layout member", "interface D { layout?: X; }"],
      ["a quoted layout member", 'type D = { "layout": X };'],
      ["a manifest member", "interface D { manifest: X; }"],
      ["a PublicLayoutSchema import", 'import type { PublicLayoutSchema } from "./layout.js";'],
      ["a LayoutOp declaration", "export type LayoutOp = { op: string };"],
    ])("api.ts: %s", (_w, src) => {
      expect(wireTypeLeaks(src).length).toBeGreaterThan(0);
    });

    it.each([
      ["a response key", "json(res, 200, { layout, meta });"],
      ["a keyed response", "json(res, 200, { layout: head.layout });"],
      ["a read", "const l = detail.layout;"],
      ["a destructure", "const { layout, ...rest } = c;"],
      ["compatLayout", "const l = compatLayout(a, b, c);"],
      ["localizeLayout", "localizeLayout(l, locale);"],
    ])("routes/translate: %s", (_w, src) => {
      expect(serverLayoutUses(src).length).toBeGreaterThan(0);
    });

    it("lets unrelated code and comments through", () => {
      expect(wireTypeLeaks("interface D { blueprint: B; } // layout: X")).toEqual([]);
      expect(
        serverLayoutUses('const s = "layout"; // res.layout\njson(res, 200, { meta });')
      ).toEqual([]);
    });
  });
});
