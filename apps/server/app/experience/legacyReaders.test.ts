import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// ── The remaining readers of the legacy projection (slice 6.2 R1; shrunk by 6.3 D1b) ─────────────
// `public_layout` / `private_manifest` and the artifact model (`planToArtifacts`, `planFromCheckpoint`,
// `experienceToArtifacts`) were kept until 6.3. D1b made the SERVER stop reading and writing the
// columns: services/, http/, store/dashboards.ts and main.ts are no longer on this list (zero hits,
// asserted below), and the lazy conversion and dual-write bridge are gone. What is left is the
// files that own or migrate the columns. (D1c turned the planner's artifact model into an internal
// plan IR, `planner/plan.ts`, and renamed its entry points: `planToIr`, `irToPlan`, `irToExperience`,
// `diffIr`, `experienceToIr`; no planner file reads a legacy projection any more.) A new reader
// fails here; a reader that is deleted must come off the list (the counts are exact, and only ever
// go down).

type Why =
  | "columns" // the schema/migration code that owns the legacy columns
  | "authoring"; // the AUTHORING model's own `version.layout` (the A3 rehash, the old lineage store), not a checkpoint

const ALLOWED: Record<string, { hits: number; why: Why; note: string }> = {
  "app/store/migrate.ts": {
    hits: 2,
    why: "columns",
    note: "the guarded ALTER that makes public_layout / private_manifest nullable (D1b); the drop migration (X1) removes them",
  },
  "app/store/migrations/legacy/legacyConversion.ts": {
    hits: 8,
    why: "columns",
    note: "the one legacy-row conversion, now the batch migration's only (D1b removed the lazy dashboard path)",
  },
  "app/store/migrations/legacy/legacyIdentity.ts": {
    hits: 7,
    why: "columns",
    note: "6.3 V1: the content-identity proof reads the legacy row (+ the reverse projection it replaces as the gate); vendored under legacy/ in 6.3 E1, deleted with the legacy model after X1",
  },
  "app/store/migrations/2026-09-23-dashboards-experience.ts": {
    hits: 5,
    why: "columns",
    note: "the 6.1 batch migration (reads the legacy row; the reverse check moved to legacyIdentity.ts in V1)",
  },
  "app/store/migrations/dashboardsVerify.ts": {
    hits: 5,
    why: "columns",
    note: "6.3 V1: `--verify` re-runs the conversion on the live legacy rows",
  },
  "app/store/migrations/2026-10-drop-legacy.ts": {
    hits: 8,
    why: "columns",
    note: "6.3 X1: the drop itself (DROP COLUMN public_layout / private_manifest, the lock list and the archive of the waived checkpoint rows)",
  },
  "app/store/migrations/dropExport.ts": {
    hits: 6,
    why: "columns",
    note: "6.3 X1: the forensic export reads the legacy columns it is about to drop",
  },
  "app/store/migrations/dropState.ts": {
    hits: 2,
    why: "columns",
    note: "6.3 X1: the boot guard's probe for whether the legacy columns still exist",
  },
  "app/store/migrations/legacy/ddl.ts": {
    hits: 2,
    why: "columns",
    note: "6.3 X1: the legacy DDL the migrations' own tests recreate (the fresh baseline no longer has the columns)",
  },
  "app/store/migrations/2026-10-authoring-experience.ts": {
    hits: 1,
    why: "authoring",
    note: "A3 rehash: loadLegacy reads r.layout off the AUTHORING `blueprint_versions` rows (not a checkpoint); deleted with the table in 6.3",
  },
};

/** A bridge / column name, or `<checkpoint-ish receiver>.layout|manifest`. */
const READER =
  /\b(public_layout|private_manifest|experienceToArtifacts|planFromCheckpoint|planToArtifacts|saveArtifacts|applyOpsToArtifacts|legacyHydrate|injectUserRender|convertLegacyRow|LEGACY_ROW_COLUMNS|ensureExperience|reviseFromArtifacts)\b|\b(head|checkpoint|ckpt|source|src|served|cp|kept|written|next|row|r|c)\.(layout|manifest)\b/g;

// ── Viewer-facing directories: ANY legacy-named property, whatever the receiver ──────────────
// The READER regex above only knows some receiver names (`snap.layout`, `ck.layout` or
// `const { layout } = ckpt` escape it). Where a response is built for a VIEWER nothing may touch
// the columns at all, so these files are scanned by AST for ANY `.layout|manifest|public_layout|
// private_manifest` access (dot or string-literal element access) and any destructuring of those
// keys. The few hits below read something that is NOT a checkpoint; the counts are exact.
const VIEWER_DIRS = ["app/mcp/", "app/surface/", "app/codegen/", "app/eval/", "scripts/"];
const VIEWER_FILES = ["app/services/codegen.ts", "app/services/experiments.ts"];
const LEGACY_KEYS = new Set(["layout", "manifest", "public_layout", "private_manifest"]);

// A4b ported the last three (the MCP authoring payload and the two content-extraction scripts'
// blueprint halves) to the Experience / compiled Blueprint: nothing here reads a legacy-named
// property any more, and an entry must not come back without a reason and an exact count.
const VIEWER_ALLOWED: Record<string, { hits: number; note: string }> = {};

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

  it("the dashboard runtime reads no legacy projection at all (6.3 D1b)", () => {
    const runtime = [...found.keys()].filter(
      (f) =>
        f.startsWith("app/services/") ||
        f.startsWith("app/http/") ||
        f === "app/store/dashboards.ts" ||
        f === "app/main.ts" ||
        f === "app/store/schemaGeneration.ts"
    );
    expect(runtime).toEqual([]);
    // Not vacuous: the scan does see a reader in a services/ path (it is the same regex).
    expect("saveArtifacts(x); legacyHydrate(y);".match(READER)?.length).toBe(2);
    // ...and a RUNTIME re-import of the legacy conversion (the lazy path D1b deleted) is caught by name.
    expect(
      "convertLegacyRow(r); LEGACY_ROW_COLUMNS; ensureExperience(c); reviseFromArtifacts(a);".match(
        READER
      )?.length
    ).toBe(4);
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
    "app/store/migrations/dropCli.ts": {
      hits: 1,
      note: "attestation.manifest / the export manifest: the EXPORT's MANIFEST.json, not a checkpoint manifest",
    },
    "app/store/migrations/legacy/forward.ts": {
      hits: 2,
      note: "bp.layout / state.layout: the Blueprint's own layout node (authoring forward)",
    },
    "app/store/migrations/legacy/provider.ts": {
      hits: 1,
      note: "bp.layout: the Blueprint's own layout node (authoring providers)",
    },
    "app/store/migrations/legacy/roundtrip.ts": {
      hits: 1,
      note: "bp.layout: the Blueprint's own layout node (round-trip canonicalisation)",
    },
    "app/store/migrations/legacy/apply.ts": {
      hits: 14,
      note: "base.layout / op.node: the frozen legacy reducer over the Blueprint's own layout node (vendored from shared in E1)",
    },
    "app/store/migrations/legacy/model.ts": {
      hits: 1,
      note: "bp.layout: the frozen legacy Blueprint's artifact projection (vendored from shared in E1)",
    },
    "app/store/migrations/authoringPlan.ts": {
      hits: 2,
      note: "v.layout: the AUTHORING version row's layout (A3 rehash plan: blueprintOf + order-key census), not a checkpoint",
    },
    "app/experience/blueprintWidgets.ts": {
      hits: 1,
      note: "blueprint.layout: the compiled Blueprint's own layout node",
    },
    // 6.3 D1c: the planner's INTERNAL plan IR is `{ layout: PlanLayout, manifest: PlanManifest }`
    // (planner/plan.ts; never persisted, served or exported). These read that in-memory IR, not a
    // checkpoint column; the regex above no longer lists any of these files (zero hits).
    "app/compose/validatePlan.ts": { hits: 1, note: "ir.manifest: the plan IR's steps (sampling)" },
    "app/experience/convert.ts": {
      hits: 4,
      note: "IR <-> Experience conversion reads/builds the plan IR's layout and manifest",
    },
    "app/planner/genuiPlanner.ts": {
      hits: 16,
      note: "the planner composes through the plan IR (layout + manifest) and materialises an Experience",
    },
    "app/planner/plan.ts": {
      hits: 4,
      note: "the plan IR's own definition and lowering (planToIr / irToPlan)",
    },
    "app/http/server.ts": { hits: 1, note: "serverI18n.manifest(): the i18n manifest, not a plan" },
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
