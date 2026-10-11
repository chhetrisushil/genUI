import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { authoringCatalogFor } from "../authoring/catalog";
import { DEPLOYED_RENDERER_KINDS } from "./deployedKinds";

// Presubmit's renderer-coverage check asks whether the DEPLOYED client draws a kind. The server
// cannot import the web registry, so the set is mirrored; this is the drift alarm.

describe("DEPLOYED_RENDERER_KINDS", () => {
  it("is exactly the kinds the web registry registers", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../../web/src/studio/genui-registry.ts"),
      "utf8"
    );
    const block = /const TAG_FOR_KIND[^=]*=\s*\{([\s\S]*?)\n\};/.exec(src)?.[1] ?? "";
    const kinds = [...block.matchAll(/^\s*([A-Za-z0-9]+):/gm)].map((m) => m[1] as string);
    expect(kinds.length).toBeGreaterThan(5);
    expect([...DEPLOYED_RENDERER_KINDS].sort()).toEqual([...kinds].sort());
  });

  it("covers every kind the authoring catalogue resolves a node to on web", () => {
    const kinds = new Set<string>();
    for (const entry of authoringCatalogFor("alice").entries) {
      const web = (entry as { surfaces?: Record<string, { kind?: string }> }).surfaces?.web;
      if (web?.kind !== undefined) kinds.add(web.kind);
    }
    expect(kinds.size).toBeGreaterThan(0);
    for (const k of kinds) expect(DEPLOYED_RENDERER_KINDS.has(k), k).toBe(true);
  });
});
