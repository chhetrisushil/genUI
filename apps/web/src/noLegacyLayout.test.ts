import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── Guard (6.3 C1 + C2): the web app and the TUI do not read the legacy layout projection ──────────────────────
//
// The server still sends `layout` (the legacy PublicLayout compat field) to edit rights until D1a
// removes it. The studio, shared, experiment and embed surfaces, and the terminal studio (apps/tui),
// draw the served WIRE (a compiled Blueprint) only. This fails when a non-test web/TUI/client source
//   1. reads `.layout` / `["layout"]` off anything but a compiled Blueprint,
//   2. binds or writes a `layout` property or destructured `layout`,
//   3. imports a legacy layout TYPE or the optimistic layout fold from `@genui/shared`/ui-sdk, or
//      imports `@genui/ui-sdk` at all (the package is replaced by `@genui/client`).
// Tests are exempt: fixtures mimic the server's response, compat field included, precisely to
// prove nothing reads it. Each rule has a negative case below, so the scan cannot pass vacuously.

/**
 * `blueprint.layout` is the loom Blueprint's own root layout node: a compiled-wire field, not legacy.
 * The allow is by RECEIVER TEXT, so a legacy detail must never be named `blueprint` (or bound to
 * `wire.blueprint` / `this.blueprint`): rename the variable instead of widening this set.
 */
const BLUEPRINT_RECEIVERS = new Set(["blueprint", "wire.blueprint", "this.blueprint"]);
const BANNED_NAMES = new Set([
  "PublicLayoutSchema",
  "PublicLayout",
  "UIComponent",
  "LayoutNode",
  "applyOpsLocally",
]);
const BANNED_MODULES = new Set(["@genui/ui-sdk"]);

/** The text of a property name, quotes stripped; a computed `["layout"]` counts as `layout`. */
function keyText(name: ts.PropertyName | ts.BindingName, sf: ts.SourceFile): string {
  if (ts.isComputedPropertyName(name)) {
    return ts.isStringLiteralLike(name.expression) ? name.expression.text : name.getText(sf);
  }
  if (ts.isStringLiteralLike(name)) return name.text;
  return name.getText(sf);
}

function legacyLayoutReads(source: string, fileName = "x.ts"): string[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true);
  const out: string[] = [];
  const at = (n: ts.Node, what: string): void => {
    const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    out.push(`${fileName}:${line + 1}: ${what}`);
  };
  const checkModule = (n: ts.Node, spec: string): void => {
    if (BANNED_MODULES.has(spec)) at(n, `imports ${spec}`);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "layout") {
      if (!BLUEPRINT_RECEIVERS.has(n.expression.getText(sf))) at(n, "reads `.layout`");
    } else if (
      ts.isElementAccessExpression(n) &&
      ts.isStringLiteralLike(n.argumentExpression) &&
      n.argumentExpression.text === "layout"
    ) {
      if (!BLUEPRINT_RECEIVERS.has(n.expression.getText(sf))) at(n, 'reads ["layout"]');
    } else if (
      (ts.isPropertyAssignment(n) ||
        ts.isShorthandPropertyAssignment(n) ||
        ts.isMethodDeclaration(n)) &&
      keyText(n.name, sf) === "layout"
    ) {
      at(n, "binds a `layout` property");
    } else if (ts.isJsxAttribute(n) && n.name.getText(sf) === "layout") {
      // `<C layout={x} />`: the TUI is Ink/React, a prop is a binding too.
      at(n, "binds a JSX `layout` attribute");
    } else if (ts.isBindingElement(n)) {
      // `{ layout }`, `{ layout: l }` (the PROPERTY name), `{ "layout": l }`, `{ ["layout"]: l }`.
      const prop = n.propertyName ? keyText(n.propertyName, sf) : undefined;
      if (
        prop === "layout" ||
        (!n.propertyName && ts.isIdentifier(n.name) && n.name.text === "layout")
      )
        at(n, "destructures `layout`");
    } else if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      checkModule(n, n.moduleSpecifier.text);
      const bindings = n.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (BANNED_NAMES.has(imported)) at(el, `imports legacy ${imported}`);
        }
      }
    } else if (ts.isExportDeclaration(n)) {
      // `export { X } from "@genui/ui-sdk"` / `export * from "…"`.
      if (n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier))
        checkModule(n, n.moduleSpecifier.text);
      if (n.exportClause && ts.isNamedExports(n.exportClause)) {
        for (const el of n.exportClause.elements) {
          const exported = (el.propertyName ?? el.name).text;
          if (BANNED_NAMES.has(exported)) at(el, `exports legacy ${exported}`);
        }
      }
    } else if (
      ts.isCallExpression(n) &&
      n.arguments.length > 0 &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(n.expression) && n.expression.text === "require"))
    ) {
      // `import("…")` and `require("…")`.
      checkModule(n, n.arguments[0].text);
    } else if (ts.isImportTypeNode(n)) {
      // `import("@genui/shared").PublicLayout`.
      if (ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal))
        checkModule(n, n.argument.literal.text);
      if (n.qualifier) {
        const q = n.qualifier.getText(sf).split(".")[0] ?? "";
        if (BANNED_NAMES.has(q)) at(n, `imports legacy ${q}`);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../..");

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name) && !/\.(test|spec|test-support)\.tsx?$/.test(e.name))
      out.push(p);
  }
  return out;
}

describe("the web app and the TUI do not read the legacy layout projection", () => {
  const files = [
    ...sources(path.join(root, "apps/web/src")),
    ...sources(path.join(root, "packages/client/src")),
    ...sources(path.join(root, "apps/authoring/src")),
    ...sources(path.join(root, "apps/tui/src")),
  ];

  it("scans the studio, the store, the pages and the client (not vacuous)", () => {
    const names = files.map((f) => path.relative(root, f));
    expect(files.length).toBeGreaterThan(20);
    for (const must of [
      "apps/web/src/pages/studio-page.ts",
      "packages/client/src/DashboardStore.ts",
      "apps/web/src/genui-page.ts",
      "apps/web/src/studio/wire.ts",
      "packages/client/src/GenUIClient.ts",
      "apps/authoring/src/main.ts",
      "apps/tui/src/screens/StudioScreen.tsx",
      "apps/tui/src/studio/cells.ts",
    ])
      expect(names).toContain(must);
  });

  // The HTTP client's DTO return types still name the server's compat field until D1a removes
  // the `layout` fields from api.ts; it only TYPES them, nothing reads one. Exact, with a reason.
  const ALLOWED: Record<string, string[]> = {
    "packages/client/src/GenUIClient.ts": ["imports legacy PublicLayoutSchema"],
  };

  it("finds nothing (beyond the exact, reasoned allowlist)", () => {
    const seen: Record<string, string[]> = {};
    const hits = files.flatMap((f) => {
      const rel = path.relative(root, f);
      return legacyLayoutReads(fs.readFileSync(f, "utf8"), rel).filter((h) => {
        const what = h.replace(/^[^:]+:\d+: /, "");
        if (ALLOWED[rel]?.includes(what)) {
          (seen[rel] ??= []).push(what);
          return false;
        }
        return true;
      });
    });
    expect(hits).toEqual([]);
    // An allowlist entry that no longer matches must be deleted, not left to rot.
    expect(seen).toEqual(ALLOWED);
  });

  it("scans .tsx too (the TUI is Ink/React): a read inside JSX is found", () => {
    expect(
      legacyLayoutReads("const T = () => <b>{res.layout.title}</b>;", "x.tsx").length
    ).toBeGreaterThan(0);
  });

  describe("fires on each violation (negative cases)", () => {
    const bad: [string, string][] = [
      ["a `.layout` read off a dashboard detail", "const l = res.layout;"],
      ["an optional-chained read", "const l = detail?.layout ?? null;"],
      ["a signal write of it", "this.store.layout.set(res.layout);"],
      ["a bracket read", 'const l = res["layout"];'],
      ["a destructure", "const { layout } = res;"],
      ["a renamed destructure", "const { layout: l } = x;"],
      ["a quoted destructure", 'const { "layout": l } = x;'],
      ["a computed destructure", 'const { ["layout"]: l } = x;'],
      ["a quoted key", 'const o = { "layout": x };'],
      ["a computed key", 'const o = { ["layout"]: x };'],
      ["a `layout` method", "const o = { layout() {} };"],
      ["a dynamic import of ui-sdk", 'const m = await import("@genui/ui-sdk");'],
      ["a re-export from ui-sdk", 'export { GenUIClient } from "@genui/ui-sdk";'],
      ["a star re-export from ui-sdk", 'export * from "@genui/ui-sdk";'],
      ["a re-export of a legacy name", 'export type { PublicLayout } from "@genui/shared";'],
      ["an import type of a legacy name", 'type T = import("@genui/shared").PublicLayout;'],
      ["an import type of ui-sdk", 'type T = import("@genui/ui-sdk").Foo;'],
      ["a require of ui-sdk", 'const m = require("@genui/ui-sdk");'],
      ["an object-literal binding", "const o = { layout: x };"],
      ["a shorthand binding", "const o = { layout };"],
      ["a legacy type import", 'import type { PublicLayoutSchema } from "@genui/shared";'],
      ["an aliased legacy import", 'import { UIComponent as C } from "@genui/shared";'],
      ["the optimistic fold", 'import { applyOpsLocally } from "@genui/ui-sdk";'],
      ["the ui-sdk package", 'import { GenUIClient } from "@genui/ui-sdk";'],
    ];
    it.each(bad)("%s", (_what, src) => {
      expect(legacyLayoutReads(src).length).toBeGreaterThan(0);
    });

    it("fires on a JSX `layout` attribute (the TUI is .tsx)", () => {
      expect(
        legacyLayoutReads("const T = () => <C layout={x} />;", "x.tsx").length
      ).toBeGreaterThan(0);
      expect(legacyLayoutReads("const T = () => <C title={x} />;", "x.tsx")).toEqual([]);
    });

    it("lets a compiled Blueprint's own `layout` through", () => {
      expect(legacyLayoutReads("walk(blueprint.layout); walk(wire.blueprint.layout);")).toEqual([]);
      expect(legacyLayoutReads("const x = wire.blueprint.layout;")).toEqual([]);
      expect(legacyLayoutReads('import("@genui/shared").then((m) => m.ok);')).toEqual([]);
    });

    it("ignores a comment or string that merely says layout", () => {
      expect(legacyLayoutReads('// res.layout\nconst s = "res.layout";')).toEqual([]);
    });
  });
});
