import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── Slice 6.3 fitness guards: deleted packages stay deleted (G-B), no gx-* elements (G-C), the legacy
// artifact model is gone from the planner (G-A, D1c slice) ──────────────────────────────────────────
// `widgets-lit` and `renderer-terminal` were deleted in G1a, `ui-sdk` in C2. The loom-ui renderers own drawing now;
// genUI defines no `gx-*` custom element. Deleted names must not creep back as a directory, a
// dependency, a lockfile entry, or an element definition.
//
// NOT flagged: `--gx-*` CSS custom properties and `data-gx-*` attributes. They are the published-page
// theming contract (`StyleTokens`, api.ts), not elements; renaming them is a product break, not a deletion.
// (A tag is `<gx-` / `"gx-`, a token is `--gx-`, so the two patterns below cannot collide.)

const REPO = path.resolve(__dirname, "../../../..");

// `ui-sdk` was deleted in C2 (the TUI moved onto `@genui/client` and its own DashboardStore).
const DELETED_PACKAGES = ["widgets-lit", "renderer-terminal", "ui-sdk"];
const DELETED_SCOPES = DELETED_PACKAGES.map((n) => `@genui/${n}`);

/** G-B: which deleted package directories exist, which package.json files depend on one. */
function deletedPackageViolations(
  dirExists: (rel: string) => boolean,
  manifests: Array<{ file: string; json: Record<string, unknown> }>,
  lockfile: string
): string[] {
  const out: string[] = [];
  for (const n of DELETED_PACKAGES)
    if (dirExists(`packages/${n}`)) out.push(`dir packages/${n} exists`);
  for (const { file, json } of manifests) {
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const deps = (json[field] ?? {}) as Record<string, string>;
      for (const s of DELETED_SCOPES) if (s in deps) out.push(`${file} ${field} depends on ${s}`);
    }
  }
  for (const s of DELETED_SCOPES)
    if (lockfile.includes(s)) out.push(`pnpm-lock.yaml mentions ${s}`);
  for (const n of DELETED_PACKAGES) {
    if (lockfile.includes(`packages/${n}:`))
      out.push(`pnpm-lock.yaml has an importer packages/${n}`);
  }
  return out;
}

/** G-C: a `gx-` element DEFINITION or TAG in a source string. `--gx-*` and `data-gx-*` are ignored. */
function gxElementViolations(source: string): string[] {
  const patterns: Array<[string, RegExp]> = [
    ["customElement decorator", /customElement\(\s*["'`]gx-/],
    ["customElements.define", /customElements\.define\(\s*["'`]gx-/],
    ["static tag", /static\s+(?:readonly\s+)?tag\s*=\s*["'`]gx-/],
    ["template tag", /<\/?gx-[a-z]/],
    ["createElement", /createElement\(\s*["'`]gx-/],
    // A gx- TAG inside a selector; `[data-gx-*]` is not a tag (preceded by "-").
    ["selector", /(?:querySelector(?:All)?|closest|matches)\(\s*["'`][^"'`]*(?<![-\w])gx-[a-z]/],
  ];
  return patterns.filter(([, re]) => re.test(source)).map(([why]) => why);
}

const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", ".git", ".turbo", "test-results"]);

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs|html)$/.test(e.name)) out.push(full);
  }
  return out;
}

function sourceRoots(): string[] {
  const roots: string[] = [];
  for (const group of ["apps", "packages"]) {
    for (const e of fs.readdirSync(path.join(REPO, group), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      roots.push(path.join(REPO, group, e.name, "src"));
    }
  }
  roots.push(
    path.join(REPO, "apps/server/app"),
    path.join(REPO, "apps/server/scripts"),
    path.join(REPO, "e2e")
  );
  return roots;
}

/** HTML entry points that sit beside an app's `src` (index.html, public.html, ...). */
function appHtmlFiles(): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(REPO, "apps"), { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(REPO, "apps", e.name);
    for (const f of fs.readdirSync(dir)) if (f.endsWith(".html")) out.push(path.join(dir, f));
  }
  return out;
}

describe("G-B: deleted packages stay deleted", () => {
  it("no directory, dependency or lockfile entry for a deleted package", () => {
    const manifests: Array<{ file: string; json: Record<string, unknown> }> = [];
    for (const group of ["apps", "packages"]) {
      for (const e of fs.readdirSync(path.join(REPO, group), { withFileTypes: true })) {
        const f = path.join(REPO, group, e.name, "package.json");
        if (e.isDirectory() && fs.existsSync(f)) {
          manifests.push({
            file: `${group}/${e.name}/package.json`,
            json: JSON.parse(fs.readFileSync(f, "utf8")),
          });
        }
      }
    }
    manifests.push({
      file: "package.json",
      json: JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")),
    });
    expect(manifests.length).toBeGreaterThan(5); // not vacuous
    const violations = deletedPackageViolations(
      (rel) => fs.existsSync(path.join(REPO, rel)),
      manifests,
      fs.readFileSync(path.join(REPO, "pnpm-lock.yaml"), "utf8")
    );
    expect(violations).toEqual([]);
  });

  it("fires on a resurrected directory, dependency and lock entry (negative case)", () => {
    const v = deletedPackageViolations(
      (rel) => rel === "packages/widgets-lit",
      [
        {
          file: "apps/x/package.json",
          json: { dependencies: { "@genui/renderer-terminal": "workspace:*" } },
        },
      ],
      "  '@genui/widgets-lit':\n"
    );
    expect(v).toEqual([
      "dir packages/widgets-lit exists",
      "apps/x/package.json dependencies depends on @genui/renderer-terminal",
      "pnpm-lock.yaml mentions @genui/widgets-lit",
    ]);
  });
});

describe("G-B: ui-sdk (deleted in C2)", () => {
  it("fires on a resurrected ui-sdk directory, dependency and importer (negative case)", () => {
    expect(
      deletedPackageViolations(
        (rel) => rel === "packages/ui-sdk",
        [
          {
            file: "apps/tui/package.json",
            json: { dependencies: { "@genui/ui-sdk": "workspace:*" } },
          },
        ],
        "  packages/ui-sdk:\n"
      )
    ).toEqual([
      "dir packages/ui-sdk exists",
      "apps/tui/package.json dependencies depends on @genui/ui-sdk",
      "pnpm-lock.yaml has an importer packages/ui-sdk",
    ]);
  });
});

describe("G-C: no gx-* custom element", () => {
  it("no source defines or draws a gx-* element", () => {
    const files = [...sourceRoots().flatMap((r) => walk(r)), ...appHtmlFiles()];
    expect(files.length).toBeGreaterThan(100); // not vacuous
    const self = path.join(REPO, "apps/server/app/experience/noLegacyWorld.test.ts");
    const bad: string[] = [];
    for (const f of files) {
      if (f === self) continue;
      const v = gxElementViolations(fs.readFileSync(f, "utf8"));
      if (v.length) bad.push(`${path.relative(REPO, f)}: ${v.join(", ")}`);
    }
    expect(bad).toEqual([]);
  });

  it("fires on each definition shape (negative cases)", () => {
    const tag = "gx-" + "thing";
    expect(gxElementViolations(`@customElement("${tag}")\nclass A {}`)).toContain(
      "customElement decorator"
    );
    expect(gxElementViolations(`customElements.define('${tag}', A)`)).toContain(
      "customElements.define"
    );
    expect(gxElementViolations(`static tag = "${tag}";`)).toContain("static tag");
    expect(gxElementViolations(`html\`<${tag}></${tag}>\``)).toContain("template tag");
    expect(gxElementViolations(`document.createElement("${tag}")`)).toContain("createElement");
    expect(gxElementViolations(`root.querySelectorAll("main ${tag}")`)).toContain("selector");
    expect(gxElementViolations(`el.closest('${tag}')`)).toContain("selector");
    // Not tags: a data attribute selector and a CSS token.
    expect(gxElementViolations(`el.querySelector("[data-${tag}]")`)).toEqual([]);
    expect(gxElementViolations(`color: var(--${tag});`)).toEqual([]);
  });

  it("ignores the --gx-* CSS tokens and data-gx-* attributes (the theming contract)", () => {
    expect(
      gxElementViolations("a { color: var(--gx-accent); --gx-bg: #000 } <div data-gx-tooltip>")
    ).toEqual([]);
  });
});

// ── G-A (D1c slice): the legacy artifact model is not declared, and the planner does not import it ──
// D1c turned the planner's artifact model into an INTERNAL plan IR (`planner/plan.ts`: PlanLayout,
// PlanManifest, PlanStep). `PrivateExecutionManifest`, `ExecutionManifest` and `ManifestNode` are
// declared nowhere any more; `PublicLayout`/`PublicLayoutSchema` survive only in packages/shared's
// layout.ts (E1 deletes it and this allowance). Imports are not flagged, only DECLARATIONS.

/** Declarations (interface / type / class / enum / variable) named in `banned`, in a source string. */
function bannedDeclarations(source: string, banned: ReadonlySet<string>): string[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      (ts.isInterfaceDeclaration(n) ||
        ts.isTypeAliasDeclaration(n) ||
        ts.isClassDeclaration(n) ||
        ts.isEnumDeclaration(n)) &&
      n.name !== undefined &&
      banned.has(n.name.text)
    )
      out.push(n.name.text);
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && banned.has(n.name.text))
      out.push(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const LEGACY_DECLS: ReadonlySet<string> = new Set([
  "PrivateExecutionManifest",
  "ExecutionManifest",
  "ManifestNode",
  "PublicLayout",
  "PublicLayoutSchema",
]);
/** E1 deletes this file; until then it is the one declaration of the shared layout schema. */
const LAYOUT_DECLARED_IN = new Map([["packages/shared/src/layout.ts", 1]]);

/** The layout symbols of @genui/shared: what the planner side may not import. */
const LAYOUT_SYMBOLS: ReadonlySet<string> = new Set([
  "PublicLayoutSchema",
  "UIComponent",
  "GridPosition",
  "View",
  "ViewKind",
  "TimeRange",
  "TimeRangePreset",
  "ComponentType",
  "KnownComponentType",
  "HydrationPriority",
  "ActionToken",
  "viewsOf",
  "groupByView",
]);
const RETIRED_MODULES = /(^|\/)(compose\/manifest|compose\/publicLayout|compose\/reshapers)$/;

/** Layout-type imports from @genui/shared and imports of a retired module, in a source string. */
function layoutImportViolations(source: string, file: string): string[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    if (spec === "@genui/shared") {
      const nb = st.importClause?.namedBindings;
      if (nb !== undefined && ts.isNamedImports(nb))
        for (const el of nb.elements)
          if (LAYOUT_SYMBOLS.has((el.propertyName ?? el.name).text))
            out.push(`${file} imports ${(el.propertyName ?? el.name).text} from @genui/shared`);
    }
    // A retired module reached relatively (`../compose/manifest`) or from inside compose/ (`./manifest`).
    const resolved =
      spec.startsWith("./") && file.includes("/compose/") ? `compose/${spec.slice(2)}` : spec;
    if (RETIRED_MODULES.test(resolved)) out.push(`${file} imports the retired module ${spec}`);
  }
  return out;
}

/** Where the planner works: it speaks the plan IR, never the shared layout types. */
const PLANNER_SIDE = [
  "apps/server/app/compose/",
  "apps/server/app/planner/",
  "apps/server/app/eval/",
  "apps/server/app/experience/convert.ts",
  "apps/server/app/experience/providerView.ts",
  "apps/server/app/experience/reshapers.ts",
];

/** The identifiers of the plan IR: they must never cross a boundary (wire, packages, clients). */
const PLAN_IR_NAME = /\b(PlanLayout|PlanManifest|PlanStep|PlanIr|PlanComponent|PlanView)\b/;

describe("G-A (D1c): the legacy artifact model is not declared; the planner speaks its own IR", () => {
  const repoFiles = (): string[] =>
    sourceRoots()
      .flatMap((r) => walk(r))
      .filter((f) => f.endsWith(".ts"));

  it("no declaration of PrivateExecutionManifest / ExecutionManifest / ManifestNode / PublicLayout*", () => {
    const files = repoFiles();
    expect(files.length).toBeGreaterThan(100); // not vacuous
    const actual = new Map<string, number>();
    for (const f of files) {
      const hits = bannedDeclarations(fs.readFileSync(f, "utf8"), LEGACY_DECLS).length;
      if (hits > 0) actual.set(path.relative(REPO, f), hits);
    }
    expect(Object.fromEntries(actual)).toEqual(Object.fromEntries(LAYOUT_DECLARED_IN));
  });

  it("the planner side imports no layout type from @genui/shared and no retired module", () => {
    const planner = repoFiles().filter((f) =>
      PLANNER_SIDE.some((p) => path.relative(REPO, f).startsWith(p))
    );
    expect(planner.length).toBeGreaterThan(30); // not vacuous
    const bad = planner.flatMap((f) =>
      layoutImportViolations(fs.readFileSync(f, "utf8"), path.relative(REPO, f))
    );
    expect(bad).toEqual([]);
  });

  it("the retired modules are gone from disk", () => {
    for (const rel of ["compose/manifest.ts", "compose/publicLayout.ts", "compose/reshapers.ts"])
      expect(fs.existsSync(path.join(REPO, "apps/server/app", rel)), rel).toBe(false);
  });

  it("the plan IR never crosses a boundary: not the wire (http/), not a package, not a client app", () => {
    const outside = repoFiles().filter((f) => {
      const rel = path.relative(REPO, f);
      return (
        rel.startsWith("packages/") ||
        rel.startsWith("apps/web/") ||
        rel.startsWith("apps/tui/") ||
        rel.startsWith("apps/authoring/") ||
        rel.startsWith("apps/server/app/http/")
      );
    });
    expect(outside.length).toBeGreaterThan(50); // not vacuous
    const self = path.join(REPO, "apps/server/app/experience/noLegacyWorld.test.ts");
    const leaked = outside
      .filter((f) => f !== self && PLAN_IR_NAME.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO, f));
    expect(leaked).toEqual([]);
  });

  it("only the planner and the legacy-row identity proof project an Experience back to the IR", () => {
    const importers = repoFiles()
      .filter((f) => !/\.(test|itest)\.ts$/.test(f))
      .filter((f) => /\bexperienceToIr\b/.test(fs.readFileSync(f, "utf8")))
      .map((f) => path.relative(REPO, f))
      .sort();
    expect(importers).toEqual([
      "apps/server/app/experience/convert.ts", // the definition
      "apps/server/app/planner/genuiPlanner.ts", // the revise prompt's "current dashboard"
      "apps/server/app/store/legacyIdentity.ts", // the migration's identity proof (deleted with the legacy model, X1/E1)
    ]);
  });

  it("fires on each violation (negative cases)", () => {
    expect(
      bannedDeclarations("export interface PrivateExecutionManifest { nodes: [] }", LEGACY_DECLS)
    ).toEqual(["PrivateExecutionManifest"]);
    expect(bannedDeclarations("export type ManifestNode = { id: string };", LEGACY_DECLS)).toEqual([
      "ManifestNode",
    ]);
    expect(
      bannedDeclarations("export const PublicLayoutSchema = z.object({});", LEGACY_DECLS)
    ).toEqual(["PublicLayoutSchema"]);
    expect(bannedDeclarations("export class ExecutionManifest {}", LEGACY_DECLS)).toEqual([
      "ExecutionManifest",
    ]);
    // An IMPORT of a banned name, or a use of it, is not a declaration.
    expect(
      bannedDeclarations(
        'import type { PublicLayoutSchema } from "x"; const a: ManifestNode = b;',
        LEGACY_DECLS
      )
    ).toEqual([]);
    expect(
      layoutImportViolations(
        'import type { PublicLayoutSchema, FilterCatalogue } from "@genui/shared";',
        "a.ts"
      )
    ).toEqual(["a.ts imports PublicLayoutSchema from @genui/shared"]);
    expect(layoutImportViolations('import { viewsOf as v } from "@genui/shared";', "a.ts")).toEqual(
      ["a.ts imports viewsOf from @genui/shared"]
    );
    expect(layoutImportViolations('import { x } from "../compose/manifest";', "b.ts")).toEqual([
      "b.ts imports the retired module ../compose/manifest",
    ]);
    expect(
      layoutImportViolations('import { x } from "./publicLayout";', "apps/server/app/compose/c.ts")
    ).toEqual(["apps/server/app/compose/c.ts imports the retired module ./publicLayout"]);
    // Not flagged: a non-layout shared import, and an unrelated `./manifest` outside compose/.
    expect(
      layoutImportViolations('import { deriveFilterCatalogue } from "@genui/shared";', "a.ts")
    ).toEqual([]);
    expect(
      layoutImportViolations('import { m } from "./manifest";', "apps/server/app/i18n/x.ts")
    ).toEqual([]);
    expect(PLAN_IR_NAME.test("const l: PlanLayout = x;")).toBe(true);
    expect(PLAN_IR_NAME.test("const l = planLayoutOf(x);")).toBe(false);
  });
});
