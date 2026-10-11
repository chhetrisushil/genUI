import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── Slice 6.3 fitness guards: deleted packages stay deleted (G-B), no gx-* elements (G-C), the legacy
// model is declared nowhere but the frozen `store/migrations/legacy/` (G-A), nothing outside the
// migrations imports it (G-F), and `v_` hashes are minted in one place only (G-H, code half) ───────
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

// ── G-A: the legacy model is not declared; the planner does not import it ───────────────────────────
// D1c turned the planner's artifact model into an INTERNAL plan IR (`planner/plan.ts`: PlanLayout,
// PlanManifest, PlanStep). E1 deleted the last declarations (`@genui/shared`'s blueprint.ts and
// layout.ts) and vendored what the migrations still READ under `store/migrations/legacy/`, as
// `Legacy*` (frozen, plan Part 5 / U-M). Imports are not flagged, only DECLARATIONS.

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

/** Declarations whose name starts with `Legacy` (the frozen model's naming; none belongs in a live package). */
function legacyPrefixedDeclarations(source: string): string[] {
  const prefixed = new Set<string>();
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const visit = (n: ts.Node): void => {
    if (
      (ts.isInterfaceDeclaration(n) ||
        ts.isTypeAliasDeclaration(n) ||
        ts.isClassDeclaration(n) ||
        ts.isEnumDeclaration(n) ||
        ts.isFunctionDeclaration(n)) &&
      n.name !== undefined &&
      /^[Ll]egacy[A-Z]/.test(n.name.text)
    )
      prefixed.add(n.name.text);
    else if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      /^[Ll]egacy[A-Z]/.test(n.name.text)
    )
      prefixed.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...prefixed];
}

const LEGACY_DECLS: ReadonlySet<string> = new Set([
  "PrivateExecutionManifest",
  "ExecutionManifest",
  "ManifestNode",
  "PublicLayout",
  "PublicLayoutSchema",
  // The authoring Blueprint (E1): `Blueprint` the COMPILED IR is imported from
  // `@loom/blueprint-runtime`, never declared here.
  "Blueprint",
  "LayoutNode",
  "WidgetNode",
]);

/** The vendored legacy model: declared ONLY in `store/migrations/legacy/`, with exactly these counts. */
const LEGACY_MODEL_NAMES: ReadonlySet<string> = new Set([
  "LegacyBlueprint",
  "LegacyLayoutNode",
  "LegacyContainerNode",
  "LegacyWidgetNode",
  "LegacyMCPToolNode",
  "LegacyProviderSpec",
  "LegacyVocabularyFloor",
  "LegacyOperation",
  "LegacyOpResult",
  "LegacyNodeId",
  "LegacyOrderKey",
  "LegacyPublicLayoutSchema",
  "LegacyUIComponent",
  "LegacyActionToken",
]);
const LEGACY_DIR = "apps/server/app/store/migrations/legacy/";
const LEGACY_MODEL_DECLARED_IN: Record<string, number> = {
  // A zod schema is a `const` AND a `type` of the same name, so each schema counts twice.
  "apps/server/app/store/migrations/legacy/model.ts": 17, // 3 interfaces/aliases of the tree + 7 schema pairs + OpResult
  "apps/server/app/store/migrations/legacy/layout.ts": 3, // LegacyActionToken, LegacyUIComponent, LegacyPublicLayoutSchema (types only)
};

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
      .filter((f) => /\.tsx?$/.test(f));

  it("no declaration of the legacy model anywhere (PublicLayout*, *ExecutionManifest, ManifestNode, Blueprint, LayoutNode, WidgetNode)", () => {
    const files = repoFiles();
    expect(files.length).toBeGreaterThan(100); // not vacuous
    const actual: string[] = [];
    for (const f of files) {
      const hits = bannedDeclarations(fs.readFileSync(f, "utf8"), LEGACY_DECLS);
      if (hits.length > 0) actual.push(`${path.relative(REPO, f)}: ${hits.join(", ")}`);
    }
    expect(actual).toEqual([]);
  });

  it("the vendored Legacy* model is declared only under store/migrations/legacy/, with exact counts", () => {
    const actual: Record<string, number> = {};
    for (const f of repoFiles()) {
      const hits = bannedDeclarations(fs.readFileSync(f, "utf8"), LEGACY_MODEL_NAMES).length;
      if (hits > 0) actual[path.relative(REPO, f)] = hits;
    }
    expect(actual).toEqual(LEGACY_MODEL_DECLARED_IN);
    for (const f of Object.keys(actual)) expect(f.startsWith(LEGACY_DIR), f).toBe(true);
  });

  it("packages/shared declares no legacy name (banned or Legacy*) and the retired modules are gone", () => {
    const files = walk(path.join(REPO, "packages/shared/src")).filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(20); // not vacuous
    const bad: string[] = [];
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      const hits = [
        ...bannedDeclarations(src, LEGACY_DECLS),
        ...bannedDeclarations(src, LEGACY_MODEL_NAMES),
        ...legacyPrefixedDeclarations(src),
      ];
      if (hits.length > 0) bad.push(`${path.relative(REPO, f)}: ${hits.join(", ")}`);
    }
    expect(bad).toEqual([]);
    for (const rel of [
      "blueprint.ts",
      "layout.ts",
      "experience-governance.ts",
      "experience-governance-entry.ts",
      "experience-governance-localization.ts",
      "experience-localization-merge.ts",
      "experience-translatable.ts",
    ])
      expect(fs.existsSync(path.join(REPO, "packages/shared/src", rel)), rel).toBe(false);
    // ...and the package does not export the retired subpath alias (U-E).
    const manifest = JSON.parse(
      fs.readFileSync(path.join(REPO, "packages/shared/package.json"), "utf8")
    ) as { exports: Record<string, unknown> };
    expect(Object.keys(manifest.exports).sort()).toEqual([".", "./governance"]);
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
      "apps/server/app/store/migrations/legacy/legacyIdentity.ts", // the migration's identity proof (frozen in E1, deleted with the legacy model after X1)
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
    // E1: the authoring Blueprint's names, and the Legacy* prefix in a live package.
    expect(bannedDeclarations("export const Blueprint = z.object({});", LEGACY_DECLS)).toEqual([
      "Blueprint",
    ]);
    expect(bannedDeclarations("export type LayoutNode = A | B;", LEGACY_DECLS)).toEqual([
      "LayoutNode",
    ]);
    expect(bannedDeclarations("export interface WidgetNode { id: string }", LEGACY_DECLS)).toEqual([
      "WidgetNode",
    ]);
    expect(bannedDeclarations("export interface LegacyBlueprint {}", LEGACY_MODEL_NAMES)).toEqual([
      "LegacyBlueprint",
    ]);
    expect(legacyPrefixedDeclarations("export function legacyThing() {}")).toEqual(["legacyThing"]);
    expect(legacyPrefixedDeclarations("export const LegacyRow = 1;")).toEqual(["LegacyRow"]);
    expect(legacyPrefixedDeclarations("export const legacy = 1; const Legacyish = 2;")).toEqual([]);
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

// ── G-F: the import fence around the frozen legacy model ─────────────────────────────────────────
// `store/migrations/legacy/` is importable ONLY from `store/migrations/**` and from the migration
// integration tests. A runtime module that imports it would keep the old model alive in production
// code; the frozen directory exists so that nothing live can name it (ruling U-M).
//
// SCOPE: the fence is DIRECT-import only. Live boot code reaches the legacy model TRANSITIVELY:
// `store/schemaGeneration.ts` -> `migrations/dashboardsVerify` -> `legacy/legacyConversion`. That is
// allowed; it is removed at X1 with the legacy model. The second fence below (G-F2) is what keeps
// that transitive reach from growing: only `schemaGeneration.ts`, the migration CLIs/scripts and tests
// may import `store/migrations/**` from outside it.

const FENCED_DIR = "apps/server/app/store/migrations/legacy";
const FENCE_INSIDE = "apps/server/app/store/migrations/";
/** The migration itests, by pattern; plus reasoned exceptions by name. */
const FENCE_MIGRATE_ITESTS = /^apps\/server\/test\/migrate-[\w-]+\.itest\.ts$/;
const FENCE_EXCEPTIONS: Record<string, string> = {
  "apps/server/test/db.ts":
    "migrateLoomDb({ legacy: true }): the migrations' own itests ask for the pre-6.3 objects (legacy/ddl.ts) a fresh database no longer has",
  "apps/server/test/authoring.itest.ts":
    "seeds a LEGACY authoring world (legacySeed.test-support) to prove the unmigrated-database 503 boot guard on the real routes",
};

/** Every module specifier a source string imports, re-exports, dynamically imports or mocks. */
function moduleSpecifiers(source: string): string[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(n.moduleSpecifier)
    )
      out.push(n.moduleSpecifier.text);
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) {
      if (ts.isStringLiteralLike(n.argument.literal)) out.push(n.argument.literal.text);
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      const isImportCall = callee.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(callee) && callee.text === "require";
      const isMock =
        name !== undefined && ["mock", "doMock", "importActual", "importMock"].includes(name);
      const first = n.arguments[0];
      if (
        (isImportCall || isRequire || isMock) &&
        first !== undefined &&
        ts.isStringLiteralLike(first)
      )
        out.push(first.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Specifiers in `source` (a file at repo-relative `fileRel`) that resolve into the fenced directory. */
function fenceViolations(source: string, fileRel: string): string[] {
  if (fileRel.startsWith(FENCE_INSIDE)) return [];
  if (FENCE_MIGRATE_ITESTS.test(fileRel) || fileRel in FENCE_EXCEPTIONS) return [];
  const dir = path.posix.dirname(fileRel);
  return moduleSpecifiers(source)
    .filter((spec) => {
      if (!spec.startsWith(".")) return /(^|\/)store\/migrations\/legacy(\/|$)/.test(spec);
      const resolved = path.posix.normalize(path.posix.join(dir, spec));
      return resolved === FENCED_DIR || resolved.startsWith(`${FENCED_DIR}/`);
    })
    .map((spec) => `${fileRel} imports ${spec}`);
}

describe("G-F: nothing outside store/migrations/** imports the frozen legacy directory", () => {
  const scanned = (): string[] => [
    ...sourceRoots().flatMap((r) => walk(r)),
    ...walk(path.join(REPO, "apps/server/test")),
  ];

  it("no module outside the migrations (and the migrate itests) reaches legacy/", () => {
    const files = scanned().filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(200); // not vacuous
    const bad = files.flatMap((f) =>
      fenceViolations(fs.readFileSync(f, "utf8"), path.relative(REPO, f))
    );
    expect(bad).toEqual([]);
  });

  it("the fence is not vacuous: the migrations really do import legacy/, and so do the named itests", () => {
    const importers = scanned()
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => path.relative(REPO, f))
      .filter((rel) => !rel.startsWith(`${FENCED_DIR}/`))
      .filter((rel) => {
        const src = fs.readFileSync(path.join(REPO, rel), "utf8");
        const dir = path.posix.dirname(rel);
        return moduleSpecifiers(src).some((spec) => {
          if (!spec.startsWith(".")) return false;
          return path.posix.normalize(path.posix.join(dir, spec)).startsWith(`${FENCED_DIR}/`);
        });
      });
    expect(importers.some((f) => f.startsWith(FENCE_INSIDE))).toBe(true);
    expect(importers.some((f) => FENCE_MIGRATE_ITESTS.test(f))).toBe(true);
    for (const f of Object.keys(FENCE_EXCEPTIONS)) expect(importers, f).toContain(f);
  });

  it("every exception names a reason", () => {
    for (const [f, why] of Object.entries(FENCE_EXCEPTIONS))
      expect(why.length, f).toBeGreaterThan(20);
  });

  it("fires on each way of reaching the fenced directory (negative cases)", () => {
    const run = (src: string, file = "apps/server/app/services/x.ts") => fenceViolations(src, file);
    expect(run('import { a } from "../store/migrations/legacy/model";')).toEqual([
      "apps/server/app/services/x.ts imports ../store/migrations/legacy/model",
    ]);
    expect(run('export * from "../store/migrations/legacy";')).toHaveLength(1);
    expect(run('const m = await import("../store/migrations/legacy/forward");')).toHaveLength(1);
    expect(run('vi.mock("../store/migrations/legacy/legacyConversion", () => ({}));')).toHaveLength(
      1
    );
    expect(
      run('type T = import("../store/migrations/legacy/model").LegacyBlueprint;')
    ).toHaveLength(1);
    expect(run('const x = require("../store/migrations/legacy/apply");')).toHaveLength(1);
    expect(run('import { a } from "./legacy/model";', "apps/server/app/store/migrate.ts")).toEqual(
      []
    ); // ./legacy/ from store/ is store/legacy, not the fenced directory
    expect(
      run('import { a } from "./store/migrations/legacy/model";', "apps/server/app/main.ts")
    ).toHaveLength(1);
    expect(
      run('import { a } from "@genui/server/app/store/migrations/legacy/model";')
    ).toHaveLength(1);
    // Not flagged: the migrations themselves, the migrate itests, a named exception, a sibling dir.
    expect(
      run('import { a } from "./legacy/model";', "apps/server/app/store/migrations/cli.ts")
    ).toEqual([]);
    expect(
      run(
        'import { a } from "../app/store/migrations/legacy/model";',
        "apps/server/test/migrate-status.itest.ts"
      )
    ).toEqual([]);
    expect(
      run('import { a } from "../store/migrations/status";', "apps/server/app/services/x.ts")
    ).toEqual([]);
    // A non-migrate itest is NOT exempt unless it is a named exception.
    expect(
      run(
        'import { a } from "../app/store/migrations/legacy/model";',
        "apps/server/test/api-matrix.itest.ts"
      )
    ).toHaveLength(1);
  });
});

// ── G-H (code half): a `v_` content address is minted in exactly one place ────────────────────────
// The old authoring addresses (`v_<40 hex>`) are read, never written, once E1 lands. The one minter is
// `hashLegacyBlueprint` in `legacy/model.ts`; the shape RECOGNIZERS (the migration's census) live in
// `store/migrations/**` only. (The database half, CHECK constraints, is X1's.)

const V_MINTER = /`v_\$\{|["']v_["']\s*\+/g;
const V_SHAPE = /\^v_\[0-9a-f\]\{40\}\$/g;
const TEST_FILE = /\.(test|itest|perf\.test)\.tsx?$|\.test-support\.ts$/;
const stripComments = (src: string): string =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

describe("G-H (code): `v_` hashes are minted only by legacy/model.ts", () => {
  const sources = (): string[] =>
    sourceRoots()
      .flatMap((r) => walk(r))
      .filter((f) => /\.tsx?$/.test(f) && !TEST_FILE.test(f) && !f.includes("/e2e/"));

  it("exactly one minter, and the shape regex only inside store/migrations/**", () => {
    const files = sources();
    expect(files.length).toBeGreaterThan(200); // not vacuous
    const minters: Record<string, number> = {};
    const shapes: Record<string, number> = {};
    for (const f of files) {
      const src = stripComments(fs.readFileSync(f, "utf8"));
      const rel = path.relative(REPO, f);
      const m = src.match(V_MINTER)?.length ?? 0;
      const s = src.match(V_SHAPE)?.length ?? 0;
      if (m > 0) minters[rel] = m;
      if (s > 0) shapes[rel] = s;
    }
    expect(minters).toEqual({ "apps/server/app/store/migrations/legacy/model.ts": 1 });
    expect(shapes).toEqual({
      "apps/server/app/store/migrations/2026-10-authoring-experience.ts": 1, // the SQL census
      "apps/server/app/store/migrations/authoringPlan.ts": 1, // LEGACY_HASH: which lineages are still legacy
      "apps/server/app/store/migrations/dropState.ts": 1, // the boot guard's "dropped by hand" probe (X1)
    });
  });

  it("fires on a minter and on the shape regex (negative cases)", () => {
    expect("return `v_${hex}`;".match(V_MINTER)?.length).toBe(1);
    expect('const h = "v_" + hex;'.match(V_MINTER)?.length).toBe(1);
    expect("const re = /^v_[0-9a-f]{40}$/;".match(V_SHAPE)?.length).toBe(1);
    expect('const sql = "^v_[0-9a-f]{40}$";'.match(V_SHAPE)?.length).toBe(1);
    // Not a minter: a comment, or a literal that merely mentions the prefix.
    expect(stripComments("// `v_${x}` in prose\nconst a = 1;").match(V_MINTER)).toBeNull();
    expect("const a = 'v_0000';".match(V_MINTER)).toBeNull();
  });
});

// ── G-F2: who may import store/migrations/** at all ───────────────────────────────────────────────
// Everything the live app reaches in `store/migrations/**` reaches the legacy model with it, so the
// set of outside importers is pinned: the boot guard `store/schemaGeneration.ts`, the migration
// CLIs/scripts (`apps/server/scripts/**`), and tests. A new live importer widens the transitive reach.

const MIGRATIONS_DIR = "apps/server/app/store/migrations";
const F2_ALLOWED = (rel: string): boolean =>
  rel === "apps/server/app/store/schemaGeneration.ts" ||
  rel.startsWith("apps/server/scripts/") ||
  rel.startsWith("apps/server/test/") ||
  rel === "e2e/boot-server.ts" || // the e2e harness migrates its scratch database before serving
  TEST_FILE.test(rel);

/** Specifiers in `source` (at repo-relative `fileRel`) that resolve into `store/migrations/**`, when `fileRel` may not. */
function migrationsImportViolations(source: string, fileRel: string): string[] {
  if (fileRel.startsWith(`${MIGRATIONS_DIR}/`) || F2_ALLOWED(fileRel)) return [];
  const dir = path.posix.dirname(fileRel);
  return moduleSpecifiers(source)
    .filter((spec) => {
      if (!spec.startsWith(".")) return /(^|\/)store\/migrations(\/|$)/.test(spec);
      const resolved = path.posix.normalize(path.posix.join(dir, spec));
      return resolved === MIGRATIONS_DIR || resolved.startsWith(`${MIGRATIONS_DIR}/`);
    })
    .map((spec) => `${fileRel} imports ${spec}`);
}

describe("G-F2: only schemaGeneration.ts, the migration scripts and tests import store/migrations/**", () => {
  it("no other module outside the directory imports it", () => {
    const files = [
      ...sourceRoots().flatMap((r) => walk(r)),
      ...walk(path.join(REPO, "apps/server/scripts")),
    ].filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(200); // not vacuous
    const bad = files.flatMap((f) =>
      migrationsImportViolations(fs.readFileSync(f, "utf8"), path.relative(REPO, f))
    );
    expect(bad).toEqual([]);
  });

  it("is not vacuous: schemaGeneration.ts and the scripts really import it", () => {
    const imports = (rel: string): boolean =>
      moduleSpecifiers(fs.readFileSync(path.join(REPO, rel), "utf8")).some((s) =>
        /migrations/.test(s)
      );
    expect(imports("apps/server/app/store/schemaGeneration.ts")).toBe(true);
    expect(imports("apps/server/scripts/migrate-authoring.ts")).toBe(true);
  });

  it("fires on a live module importing it, however it spells the import", () => {
    const run = (src: string, file = "apps/server/app/services/x.ts") =>
      migrationsImportViolations(src, file);
    expect(run('import { a } from "../store/migrations/dashboardsVerify";')).toEqual([
      "apps/server/app/services/x.ts imports ../store/migrations/dashboardsVerify",
    ]);
    expect(run('const m = await import("../store/migrations/waivers");')).toHaveLength(1);
    expect(
      run('export * from "./migrations/statusCli";', "apps/server/app/store/y.ts")
    ).toHaveLength(1);
    expect(run('import { a } from "@genui/server/app/store/migrations/waivers";')).toHaveLength(1);
    // Allowed: the boot guard, a script, a test, a test-support file, the directory itself.
    expect(
      run('import { a } from "./migrations/waivers";', "apps/server/app/store/schemaGeneration.ts")
    ).toEqual([]);
    expect(
      run('import { a } from "../app/store/migrations/waivers";', "apps/server/scripts/x.ts")
    ).toEqual([]);
    expect(
      run('import { a } from "../store/migrations/waivers";', "apps/server/app/services/x.test.ts")
    ).toEqual([]);
    expect(run('import { a } from "./waivers";', "apps/server/app/store/migrations/y.ts")).toEqual(
      []
    );
    // A sibling that merely shares a prefix is not the directory.
    expect(run('import { a } from "../store/migrationsX/y";')).toEqual([]);
  });
});

// ── G-D: no e2e spec selects a gx-* element (6.3 Z) ──────────────────────────────────────────────
// G-C already refuses a `gx-` definition or `querySelector("gx-…")` in any source INCLUDING e2e. This
// guard is the e2e-wide net: a Playwright `locator("gx-chart")`, a `page.$("gx-…")`, a CSS string with
// `gx-` as a tag, anywhere in `e2e/**`. `--gx-*` custom properties and `data-gx-*` attributes are the
// published-page theming contract and stay legal (a tag is not preceded by "-" or a word character).

const GX_TAG_IN_E2E = /(?<![-\w])gx-[a-z][\w-]*/g;

/** `gx-<tag>` mentions in an e2e source string, comments removed. */
function e2eGxSelectorViolations(source: string): string[] {
  return stripComments(source).match(GX_TAG_IN_E2E) ?? [];
}

describe("G-D: no e2e spec selects a gx-* element", () => {
  it("nothing under e2e/ names a gx-* tag", () => {
    const files = walk(path.join(REPO, "e2e")).filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(20); // 22 journeys + the harness: not vacuous
    const bad = files.flatMap((f) =>
      e2eGxSelectorViolations(fs.readFileSync(f, "utf8")).map(
        (m) => `${path.relative(REPO, f)}: ${m}`
      )
    );
    expect(bad).toEqual([]);
  });

  it("fires on a locator, a CSS string and a page.$ (negative cases)", () => {
    expect(e2eGxSelectorViolations('await page.locator("gx-chart").click();')).toEqual([
      "gx-chart",
    ]);
    expect(e2eGxSelectorViolations("const s = 'div > gx-table-row';")).toEqual(["gx-table-row"]);
    expect(e2eGxSelectorViolations('await page.$("gx-kpi");')).toEqual(["gx-kpi"]);
    expect(e2eGxSelectorViolations('page.locator("[gx-widget]")')).toEqual(["gx-widget"]);
  });

  it("ignores --gx-* tokens, data-gx-* attributes and comments", () => {
    expect(e2eGxSelectorViolations('getPropertyValue("--gx-accent")')).toEqual([]);
    expect(e2eGxSelectorViolations('page.locator("[data-gx-tooltip]")')).toEqual([]);
    expect(e2eGxSelectorViolations("// the old gx-chart element\nconst a = 1;")).toEqual([]);
  });
});

// ── G-F (a): nothing imports a deleted module or a deleted shared symbol (6.3 Z) ──────────────────
// tsc already fails an import of a package that no longer resolves; this fails EARLIER and by NAME, in
// source, tests, scripts and the e2e harness alike, and it also catches a symbol that `@genui/shared`
// no longer exports being re-added and imported (the vendored copies live under
// `store/migrations/legacy/` and are imported by relative path, never from the shared barrel).

const DELETED_SYMBOLS = new Set([
  "applyOperation",
  "foldOperations",
  "mergeThreePlane",
  "blueprintArtifact",
  "PublicLayout",
  "PublicLayoutSchema",
  "ExecutionManifest",
  "PrivateExecutionManifest",
  "LayoutNode",
  "WidgetNode",
]);

/** Imports of a deleted package, or of a deleted symbol from the shared barrel. */
function deletedImportViolations(source: string, fileRel: string): string[] {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const isShared = (s: string): boolean => s === "@genui/shared" || s.startsWith("@genui/shared/");
  const visit = (n: ts.Node): void => {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(n.moduleSpecifier) &&
      isShared(n.moduleSpecifier.text)
    ) {
      const clause = ts.isImportDeclaration(n) ? n.importClause?.namedBindings : n.exportClause;
      if (clause !== undefined && (ts.isNamedImports(clause) || ts.isNamedExports(clause)))
        for (const el of clause.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (DELETED_SYMBOLS.has(imported))
            out.push(`${fileRel} takes deleted symbol ${imported} from ${n.moduleSpecifier.text}`);
        }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  for (const spec of moduleSpecifiers(source))
    if (DELETED_SCOPES.some((s) => spec === s || spec.startsWith(`${s}/`)))
      out.push(`${fileRel} imports the deleted package ${spec}`);
  return out;
}

describe("G-F (a): no import of a deleted package or a deleted shared symbol", () => {
  it("none anywhere in the repo's source, tests, scripts and e2e", () => {
    const files = [
      ...sourceRoots().flatMap((r) => walk(r)),
      ...walk(path.join(REPO, "apps/server/test")),
    ].filter((f) => /\.tsx?$/.test(f));
    expect(files.length).toBeGreaterThan(300); // not vacuous
    const bad = files.flatMap((f) =>
      deletedImportViolations(fs.readFileSync(f, "utf8"), path.relative(REPO, f))
    );
    expect(bad).toEqual([]);
  });

  it("fires on each way of reaching a deleted module (negative cases)", () => {
    const run = (src: string) => deletedImportViolations(src, "apps/web/src/x.ts");
    expect(run('import { GenUIClient } from "@genui/ui-sdk";')).toHaveLength(1);
    expect(run('export * from "@genui/widgets-lit/register";')).toHaveLength(1);
    expect(run('const m = await import("@genui/renderer-terminal");')).toHaveLength(1);
    expect(run('import { applyOperation, other } from "@genui/shared";')).toHaveLength(1);
    expect(run('export { PublicLayoutSchema } from "@genui/shared";')).toHaveLength(1);
    expect(run('import { PublicLayoutSchema as P } from "@genui/shared/blueprint";')).toHaveLength(
      1
    );
    // Allowed: a live symbol from the barrel, and the compiled IR's `Blueprint` from loom.
    expect(run('import { ApiError } from "@genui/shared";')).toEqual([]);
    expect(run('import type { Blueprint } from "@loom/blueprint-runtime";')).toEqual([]);
  });
});
