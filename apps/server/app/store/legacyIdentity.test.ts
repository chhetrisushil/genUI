import type { PublicLayoutSchema } from "@genui/shared";
import { describe, expect, it } from "vitest";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { experienceToArtifacts } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { type LegacyRow, convertLegacyRow, intentFor } from "./legacyConversion";
import { LIFTABLE_REVERSE_CODES, judgeConversion, proveContentIdentity } from "./legacyIdentity";

// The reverse-projection lift (V1): which rows may convert although the legacy columns cannot
// carry them back, and the content-identity proof behind each.

async function base() {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan");
  if (fx === undefined) throw new Error("fixture gone");
  return fx;
}
function rowOf(layout: PublicLayoutSchema, manifest: PrivateExecutionManifest): LegacyRow {
  return {
    id: "cp1",
    dashboard_id: "d1",
    seq: 0,
    kind: "generate",
    label: "p",
    public_layout: { ...layout, blueprintId: "d1" },
    private_manifest: manifest,
    parent_checkpoint_id: null,
    owner_id: "alice",
    created_at: new Date("2026-09-23T00:00:00Z"),
  };
}
function convert(row: LegacyRow) {
  const c = convertLegacyRow(row, intentFor(undefined, row.public_layout.title), undefined);
  if (!c.ok) throw new Error(`does not convert: ${JSON.stringify(c.findings)}`);
  return c;
}
async function sharedHandleMismatch() {
  const fx = await base();
  const layout = structuredClone(fx.layout);
  const manifest = structuredClone(fx.manifest);
  const comps = layout.components.filter((c) => c.opaqueHandle !== undefined);
  const a = comps[0] as (typeof comps)[number];
  const b = comps.find((c) => c.type !== a.type) as (typeof comps)[number];
  manifest.nodes = manifest.nodes.filter((n) => n.outputHandle !== b.opaqueHandle);
  b.opaqueHandle = a.opaqueHandle;
  return rowOf(layout, manifest);
}
async function typeDiffersFromNode() {
  const fx = await base();
  const layout = structuredClone(fx.layout);
  const c = layout.components.find((x) => x.id === "revenue_summary");
  if (c === undefined) throw new Error("fixture changed");
  c.type = "data_table";
  return rowOf(layout, fx.manifest);
}

describe("judgeConversion — the reverse check is replaced by an identity proof", () => {
  it("a row the columns carry back converts with nothing lifted", async () => {
    const fx = await base();
    const row = rowOf(fx.layout, fx.manifest);
    expect(judgeConversion(row, convert(row))).toEqual({ kind: "convert", lifted: [] });
  });

  for (const [code, build] of [
    ["shared-handle-type-mismatch", sharedHandleMismatch],
    ["unprojectable-reshaper", typeDiffersFromNode],
  ] as const) {
    it(`${code}: lifted - converts, the lifted finding is NAMED (warn), and the identity proof is empty`, async () => {
      const row = await build();
      const c = convert(row);
      expect(proveContentIdentity(row, c.experience, c.scripts)).toEqual([]);
      const v = judgeConversion(row, c);
      expect(v.kind).toBe("convert");
      if (v.kind !== "convert") return;
      expect(v.lifted.map((f) => f.code)).toContain(code);
      expect(v.lifted.every((f) => f.severity === "warn")).toBe(true);
    });
  }

  it("the liftable list is exactly the two representational limits (a new code is a reviewed decision)", () => {
    expect([...LIFTABLE_REVERSE_CODES].sort()).toEqual([
      "shared-handle-type-mismatch",
      "unprojectable-reshaper",
    ]);
  });

  it("a blocking reverse finding NOT on the list keeps the row legacy (refused, finding named)", async () => {
    const row = await typeDiffersFromNode();
    const c = convert(row);
    // Doctor the Experience so the reverse reports an unlisted error: an empty provider graph.
    const handle = Object.keys(c.experience.providers)[0] as string;
    const doctored = structuredClone(c);
    (doctored.experience.providers[handle] as { executionGraph: unknown[] }).executionGraph = [];
    const v = judgeConversion(row, doctored);
    expect(v.kind).toBe("refuse");
    if (v.kind === "refuse") expect(v.findings.map((f) => f.code)).toContain("empty-provider");
  });

  it("a liftable code with a content discrepancy is REFUSED with identity-unproven (never converted by guess)", async () => {
    const row = await typeDiffersFromNode();
    const c = convert(row);
    // The row says the tool is X; the (doctored) Experience runs Y.
    const handle = row.public_layout.components.find((x) => x.id === "revenue_summary")
      ?.opaqueHandle as string;
    const doctored = structuredClone(c);
    const g = doctored.experience.providers[handle]?.executionGraph;
    (g?.[g.length - 1] as { toolName: string }).toolName = "some.other_tool";
    const v = judgeConversion(row, doctored);
    expect(v.kind).toBe("refuse");
    if (v.kind === "refuse") {
      expect(v.findings.map((f) => f.code)).toContain("identity-unproven");
      expect(v.findings.map((f) => f.message).join()).toMatch(/some\.other_tool/);
    }
  });
});

describe("proveContentIdentity — each fact is checked", () => {
  it("detects a missing component, a changed type, a changed handle, changed arguments and a changed reshaper", async () => {
    const fx = await base();
    const row = rowOf(fx.layout, fx.manifest);
    const c = convert(row);
    expect(proveContentIdentity(row, c.experience, c.scripts)).toEqual([]);

    const comp = row.public_layout.components.find((x) => x.opaqueHandle !== undefined);
    if (comp === undefined) throw new Error("fixture");
    const handle = comp.opaqueHandle as string;
    const mutate = (f: (e: typeof c.experience) => void) => {
      const e = structuredClone(c.experience);
      f(e);
      return proveContentIdentity(row, e, c.scripts).join("; ");
    };
    expect(
      mutate((e) => {
        (e.root as { children: unknown[] }).children = [];
      })
    ).toMatch(/absent|count/);
    const own = (e: typeof c.experience) => {
      const g = e.providers[handle]?.executionGraph;
      return g?.[g.length - 1] as { arguments: Record<string, unknown>; toolSchemaHash: string };
    };
    expect(
      mutate((e) => {
        own(e).arguments = { injected: 1 };
      })
    ).toMatch(/arguments differ/);
    expect(
      mutate((e) => {
        own(e).toolSchemaHash = "sha256:x";
      })
    ).toMatch(/schema pin differs/);
    expect(
      mutate((e) => {
        (e.providers[handle] as { reshaping: unknown }).reshaping = {
          engine: "Named",
          scriptRef: "x|y",
        };
      })
    ).toMatch(/reshaper|script differs/);
    expect(
      mutate((e) => {
        delete (e.providers as Record<string, unknown>)[handle];
      })
    ).toMatch(/no provider/);
  });
});

// ── Dependency steps are proven too (V1 review P1) ───────────────────────────
// A lifted `unprojectable-reshaper` used to skip the reverse projection's dependency checks, and the
// proof looked only at a provider's own (last) step: a changed component-less dependency passed.
async function withDependency(q: string, retype: boolean) {
  const fx = await base();
  const layout = structuredClone(fx.layout);
  const manifest = structuredClone(fx.manifest);
  const comp = layout.components.find((x) => x.id === "revenue_summary");
  const node = manifest.nodes.find((n) => n.outputHandle === comp?.opaqueHandle);
  if (comp === undefined || node === undefined) throw new Error("fixture changed");
  manifest.nodes.push({
    ...structuredClone(node),
    id: "dep0",
    componentId: "",
    componentType: "",
    outputHandle: "dep:dep0",
    params: { q },
    dependsOn: [],
    reshape: {},
    priority: "P2",
    filterable: [],
  });
  node.dependsOn = [...node.dependsOn, "dep0"];
  if (retype) comp.type = "data_table";
  return rowOf(layout, manifest);
}

describe("judgeConversion - a dependency step cannot hide a meaning shift", () => {
  const verdict = (row: LegacyRow) => judgeConversion(row, convert(row));
  it("the reviewer's probe is refused before the lift (unretyped) and after it (retyped)", async () => {
    for (const retype of [false, true]) {
      const v = verdict(await withDependency("{{steps.zzz.output}}", retype));
      expect(v.kind, `retype=${retype}`).toBe("refuse");
    }
  });
  it("the retyped probe is refused by the IDENTITY proof naming the dependency", async () => {
    const row = await withDependency("{{steps.zzz.output}}", true);
    const v = verdict(row);
    expect(v.kind).toBe("refuse");
    if (v.kind === "refuse") expect(v.findings.map((f) => f.message).join()).toMatch(/dep0/);
  });
  it("the reverse projection itself no longer returns early under a lifted unprojectable-reshaper: the dependency is still checked", async () => {
    const row = await withDependency("{{steps.zzz.output}}", true);
    const c = convert(row);
    const back = experienceToArtifacts(c.experience, c.fields, (ref) => c.scripts.get(ref));
    const codes = back.findings.map((f) => f.code);
    expect(codes).toContain("unprojectable-reshaper");
    expect(codes).toContain("dependency-not-projected");
  });
  it("a faithful dependency lifts and converts", async () => {
    const v = verdict(await withDependency("plain", true));
    expect(v.kind).toBe("convert");
    if (v.kind === "convert")
      expect(v.lifted.map((f) => f.code)).toContain("unprojectable-reshaper");
  });
  it("each dependency fact is proven: tool, pin, arguments, dependsOn, overridable", async () => {
    const row = await withDependency("plain", true);
    const c = convert(row);
    expect(proveContentIdentity(row, c.experience, c.scripts)).toEqual([]);
    const handle = row.public_layout.components.find((x) => x.id === "revenue_summary")
      ?.opaqueHandle as string;
    const mutate = (f: (s: Record<string, unknown>) => void) => {
      const e = structuredClone(c.experience);
      const g = e.providers[handle]?.executionGraph ?? [];
      const dep = g.find((x) => x.stepId === "dep0");
      if (dep === undefined) throw new Error("no dep0 in graph");
      f(dep as never);
      return proveContentIdentity(row, e, c.scripts).join("; ");
    };
    expect(
      mutate((d) => {
        d.toolName = "x.y";
      })
    ).toMatch(/dep0: tool/);
    expect(
      mutate((d) => {
        d.toolSchemaHash = "sha256:x";
      })
    ).toMatch(/dep0: schema pin/);
    expect(
      mutate((d) => {
        d.arguments = { q: "other" };
      })
    ).toMatch(/dep0: arguments differ/);
    expect(
      mutate((d) => {
        d.dependsOn = ["nope"];
      })
    ).toMatch(/dep0: dependsOn differs/);
    expect(
      mutate((d) => {
        d.overridable = ["q", "extra"];
      })
    ).toMatch(/dep0: overridable differs/);
    expect(
      mutate((d) => {
        d.arguments = { q: "{{steps.zzz.output}}" };
      })
    ).toMatch(/no output path/);
  });
  it("an edge to a step the graph does not run is caught (the Experience would silently skip the dependency)", async () => {
    const row = await withDependency("plain", true);
    const c = convert(row);
    const handle = row.public_layout.components.find((x) => x.id === "revenue_summary")
      ?.opaqueHandle as string;
    const e = structuredClone(c.experience);
    const p = e.providers[handle];
    if (p === undefined) throw new Error("no provider");
    p.executionGraph = p.executionGraph.filter((x) => x.stepId !== "dep0");
    expect(proveContentIdentity(row, e, c.scripts).join("; ")).toMatch(
      /dependsOn dep0 is not a step in the graph/
    );
  });
});
