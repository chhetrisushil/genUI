import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

// ── Slice 6.3 fitness guards: deleted packages stay deleted (G-B), no gx-* elements (G-C) ──────────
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
