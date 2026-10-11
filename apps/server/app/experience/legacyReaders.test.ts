import * as fs from "node:fs";
import * as path from "node:path";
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
};

/** A bridge / column name, or `<checkpoint-ish receiver>.layout|manifest`. */
const READER =
  /\b(public_layout|private_manifest|experienceToArtifacts|planFromCheckpoint|planToArtifacts|saveArtifacts|applyOpsToArtifacts|legacyHydrate|injectUserRender)\b|\b(head|checkpoint|ckpt|source|src|served|cp|kept|written|next|row|r|c)\.(layout|manifest)\b/g;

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
