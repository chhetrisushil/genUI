import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── The remaining readers of the legacy projection (slice 6.2, R1) ───────────
// `checkpoint.layout` / `private_manifest` / `public_layout` and the 6.1 dual-write bridge
// (`experienceToArtifacts`) are kept until 6.3 — but after R1 only the modules below may touch
// them, each for a reason that dies with 6.3. Every dashboard-path reader that SERVES a viewer
// (public page, share, embed, experiments, MCP App, A2UI, codegen, the content-extraction scripts)
// reads the compiled Blueprint / the Experience instead and is NOT on this list. A new reader
// fails here; a reader that is deleted must come off the list (the counts are exact).

type Why =
  | "bridge" // the dual-write projection itself (Experience <-> layout/manifest), deleted in 6.3
  | "legacy-fallback" // the pre-6.1 path for a head the converter refuses (refineLegacyHead, legacyHydrate, ...)
  | "compat-field" // the `layout` response field the studio clients still read (6.3 moves them to the wire)
  | "columns" // the checkpoint store / migration that own the columns
  | "composer" // the generate/refine composer still works in artifacts and the bridge converts
  | "authoring"; // the AUTHORING model's own `version.layout` (A4b), not a checkpoint

const ALLOWED: Record<string, { hits: number; why: Why; note: string }> = {
  "app/compose/publicLayout.ts": {
    hits: 7,
    why: "bridge",
    note: "planToArtifacts / planFromCheckpoint / injectUserRender: the legacy projection's definition",
  },
  "app/compose/validatePlan.ts": {
    hits: 3,
    why: "composer",
    note: "validates a plan through its artifacts",
  },
  "app/experience/convert.ts": {
    hits: 1,
    why: "bridge",
    note: "artifactsToExperience / experienceToArtifacts",
  },
  "app/http/routes.ts": {
    hits: 1,
    why: "compat-field",
    note: "GET /api/dashboards/:id `layout` (studio-page, DashboardStore, TUI read it)",
  },
  "app/planner/genuiPlanner.ts": {
    hits: 10,
    why: "composer",
    note: "the planner composes artifacts, then materialises an Experience",
  },
  "app/services/blueprints.ts": {
    hits: 1,
    why: "authoring",
    note: "authoring head.layout (A4b)",
  },
  "app/services/dashboards.ts": {
    hits: 52,
    why: "legacy-fallback",
    note: "refineLegacyHead, applyLayoutOpsLegacy, legacyHydrate, *Legacy remap/variant/view, bridge copies (restore/fork/publish pass the source's columns)",
  },
  "app/services/experience.ts": {
    hits: 5,
    why: "bridge",
    note: "writeCheckpoint's projection, experienceOf's title fallback, convertInMemory",
  },
  "app/services/hydrate.ts": {
    hits: 1,
    why: "authoring",
    note: "authoring hydrateBlueprint (A4b)",
  },
  "app/services/legacyWire.ts": {
    hits: 2,
    why: "compat-field",
    note: "compatLayout: the one place the detail response reads the layout",
  },
  "app/services/translate.ts": {
    hits: 5,
    why: "compat-field",
    note: "localizeLayout / localizeGenerated, kept only for the studio `layout` compat field",
  },
  "app/store/blueprints.ts": { hits: 1, why: "authoring", note: "authoring lineage store" },
  "app/store/dashboards.ts": {
    hits: 6,
    why: "columns",
    note: "the checkpoint store: toCheckpointRecord / saveCheckpoint / listCheckpoints",
  },
  "app/store/legacyConversion.ts": {
    hits: 6,
    why: "columns",
    note: "the one legacy-row conversion",
  },
  "app/store/migrations/2026-09-23-dashboards-experience.ts": {
    hits: 3,
    why: "columns",
    note: "the 6.1 batch migration",
  },
  "app/store/migrations/2026-10-authoring-experience.ts": {
    hits: 1,
    why: "authoring",
    note: "A3 rehash: loadLegacy reads r.layout off the AUTHORING `blueprint_versions` rows (not a checkpoint); deleted with the table in 6.3",
  },
};

/** A bridge / column name, or `<checkpoint-ish receiver>.layout|manifest`. */
const READER =
  /\b(public_layout|private_manifest|experienceToArtifacts|planFromCheckpoint|planToArtifacts|saveArtifacts|applyOpsToArtifacts|legacyHydrate|injectUserRender)\b|\b(head|checkpoint|ckpt|source|src|served|cp|kept|written|next|row|r|c)\.(layout|manifest)\b/g;

// ── Viewer-facing directories: ANY legacy-named property, whatever the receiver ──────────────
// The READER regex above only knows some receiver names (`snap.layout`, `ck.layout` or
// `const { layout } = ckpt` escape it). Where a response is built for a VIEWER nothing may touch
// the columns at all, so these files are scanned by AST for ANY `.layout|manifest|public_layout|
// private_manifest` access (dot or string-literal element access) and any destructuring of those
// keys. The few hits below read something that is NOT a checkpoint; the counts are exact.
const VIEWER_DIRS = ["app/mcp/", "app/surface/", "app/codegen/", "app/eval/", "scripts/"];
const VIEWER_FILES = ["app/services/codegen.ts", "app/services/experiments.ts"];
const LEGACY_KEYS = new Set(["layout", "manifest", "public_layout", "private_manifest"]);

const VIEWER_ALLOWED: Record<string, { hits: number; note: string }> = {
  "app/mcp/resolve.ts": {
    hits: 1,
    note: "page.layout: the compiled Blueprint's own layout node, not a checkpoint column",
  },
  "scripts/localization-spec.ts": { hits: 1, note: "version.layout: the AUTHORING version (A4b)" },
  "scripts/extract-content-strings.ts": {
    hits: 1,
    note: "version.layout: the AUTHORING version (A4b)",
  },
};

/** Property reads / element reads / destructurings naming a legacy key, in one source text. */
function legacyKeyAccesses(source: string): number {
  const sf = ts.createSourceFile("x.ts", source, ts.ScriptTarget.Latest, true);
  let n = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && LEGACY_KEYS.has(node.name.text)) n++;
    else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      LEGACY_KEYS.has(node.argumentExpression.text)
    )
      n++;
    else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if ((ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && LEGACY_KEYS.has(key.text)) n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "dist") walk(p, out);
    } else if (
      p.endsWith(".ts") &&
      !/\.(test|itest|perf\.test)\.ts$/.test(p) &&
      !p.endsWith(".test-support.ts")
    )
      out.push(p);
  }
  return out;
}

describe("legacy projection readers", () => {
  const root = path.resolve(__dirname, "../..");
  const found = new Map<string, number>();
  for (const dir of ["app", "scripts"])
    for (const file of walk(path.join(root, dir))) {
      const hits = stripComments(fs.readFileSync(file, "utf8")).match(READER)?.length ?? 0;
      if (hits > 0) found.set(path.relative(root, file), hits);
    }

  it("only the listed modules read the legacy projection, with exactly the listed counts", () => {
    const actual = Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)));
    const expected = Object.fromEntries(
      Object.entries(ALLOWED).map(([f, v]) => [f, v.hits] as const)
    );
    expect(actual).toEqual(expected);
  });

  it("viewer-facing directories touch NO legacy-named property, bar the listed non-checkpoint reads", () => {
    const actual: Record<string, number> = {};
    const files = [
      ...VIEWER_DIRS.flatMap((d) => walk(path.join(root, d))),
      ...VIEWER_FILES.map((f) => path.join(root, f)),
    ];
    for (const file of files) {
      const hits = legacyKeyAccesses(fs.readFileSync(file, "utf8"));
      if (hits > 0) actual[path.relative(root, file)] = hits;
    }
    const expected = Object.fromEntries(
      Object.entries(VIEWER_ALLOWED).map(([f, v]) => [f, v.hits])
    );
    expect(actual).toEqual(expected);
    for (const [f, v] of Object.entries(VIEWER_ALLOWED))
      expect(v.note.length, f).toBeGreaterThan(10);
  });

  // The READER regex above only knows some receiver names. This is the AST version of the same
  // question, repo-wide: ANY module that touches a legacy-named property must be one the lists
  // above already account for, or be one of the reviewed reads below that are NOT a checkpoint
  // column (exact counts). A new reader behind an unlisted receiver name fails here.
  const NOT_A_CHECKPOINT: Record<string, { hits: number; note: string }> = {
    "app/authoring/forward.ts": {
      hits: 2,
      note: "bp.layout / state.layout: the Blueprint's own layout node (authoring forward)",
    },
    "app/authoring/provider.ts": {
      hits: 1,
      note: "bp.layout: the Blueprint's own layout node (authoring providers)",
    },
    "app/authoring/roundtrip.ts": {
      hits: 1,
      note: "bp.layout: the Blueprint's own layout node (round-trip canonicalisation)",
    },
    "app/store/migrations/authoringPlan.ts": {
      hits: 2,
      note: "v.layout: the AUTHORING version row's layout (A3 rehash plan: blueprintOf + order-key census), not a checkpoint",
    },
    "app/experience/blueprintWidgets.ts": {
      hits: 1,
      note: "blueprint.layout: the compiled Blueprint's own layout node",
    },
    "app/flows/refine-dashboard/flow.ts": {
      hits: 2,
      note: "the refine flow's own result artifacts, handed to the composer (legacy-fallback path)",
    },
    "app/http/server.ts": { hits: 1, note: "serverI18n.manifest(): the i18n manifest, not a plan" },
    "app/services/publish.ts": { hits: 1, note: "version.layout: the AUTHORING version (A4b)" },
    "app/services/release-locales.ts": {
      hits: 1,
      note: "version.layout: the AUTHORING version (A4b)",
    },
  };
  it("repo-wide, every module touching a legacy-named property is listed, whatever the receiver", () => {
    const actual: Record<string, number> = {};
    for (const dir of ["app", "scripts"])
      for (const file of walk(path.join(root, dir))) {
        if (file.endsWith("fixtures.test-support.ts")) continue;
        const hits = legacyKeyAccesses(fs.readFileSync(file, "utf8"));
        if (hits > 0) actual[path.relative(root, file)] = hits;
      }
    // The listed modules may hold MORE AST hits than regex hits (other receivers); an unlisted
    // module may hold only the reviewed non-checkpoint reads.
    const unlisted = Object.keys(actual).filter(
      (f) => !(f in ALLOWED) && !(f in VIEWER_ALLOWED) && !(f in NOT_A_CHECKPOINT)
    );
    expect(unlisted).toEqual([]);
    for (const [f, v] of Object.entries(NOT_A_CHECKPOINT)) {
      expect(actual[f], f).toBe(v.hits);
      expect(v.note.length, f).toBeGreaterThan(10);
    }
  });

  it("the viewer scan catches any receiver name, destructuring and element access", () => {
    expect(legacyKeyAccesses("const a = snap.layout;")).toBe(1);
    expect(legacyKeyAccesses("const a = ck.layout; const b = x.manifest;")).toBe(2);
    expect(legacyKeyAccesses("const { layout } = ckpt;")).toBe(1);
    expect(legacyKeyAccesses("const { layout: l, public_layout } = ckpt;")).toBe(2);
    expect(legacyKeyAccesses('const a = row["private_manifest"];')).toBe(1);
    expect(legacyKeyAccesses("const { title, other } = ckpt; const a = x.layouts;")).toBe(0);
  });

  it("no viewer-facing reader is on the list", () => {
    const servers = [
      "app/mcp/",
      "app/surface/",
      "app/codegen/",
      "app/eval/",
      "app/services/codegen.ts",
      "app/services/experiments.ts",
      "app/services/publish.ts", // authoring publish: reads the authoring model (A4b), never a checkpoint
      "scripts/",
    ];
    for (const f of Object.keys(ALLOWED))
      expect(
        servers.some((s) => f.startsWith(s)),
        `${f} must not read the projection`
      ).toBe(false);
  });

  it("every allowance names a reason", () => {
    for (const [file, v] of Object.entries(ALLOWED)) {
      expect(v.note.length, file).toBeGreaterThan(10);
    }
  });
});
