// apps/server/app/services/lineage.test.ts
import { type Experience, type Finding, findNode } from "@loom-ui/core";
import { describe, expect, it } from "vitest";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { reviseFromArtifacts } from "./experience";

const INTENT = { objective: "x", source: "user" as const };
const META = { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" };

// `artifactsToExperience` never throws and is already sealed when `experience` is present; it's
// undefined iff the ops didn't replay or conversion failed. This fixture is known-good.
function mustConvert(r: { experience: Experience | undefined; findings: Finding[] }): Experience {
  if (r.experience === undefined || blockingFindings(r.findings).length > 0)
    throw new Error(`fixture did not convert: ${JSON.stringify(r.findings)}`);
  return r.experience;
}

describe("reviseFromArtifacts — a writer's new artifacts as the next version", () => {
  it("diffs against the head, so the new version's parent is the head (lineage)", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const conv = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    const experience = mustConvert(conv);
    const head = { experience, fields: conv.fields, versionHash: experience.versionHash };
    const moved = {
      ...fx.layout,
      components: fx.layout.components.map((c) =>
        c.id === "revenue_summary" ? { ...c, position: { ...c.position, x: 0, y: 12 } } : c
      ),
    };
    const next = reviseFromArtifacts(head, {
      dashboardId: "d",
      ownerId: "alice",
      layout: moved,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    expect(next.ok).toBe(true);
    if (!next.ok) return;
    expect(next.experience.parents).toEqual([head.versionHash]);
    expect(next.experience.versionHash).not.toBe(head.versionHash);
    expect(findNode(next.experience.root, "revenue_summary")).toMatchObject({ row: 13, column: 1 });
  });

  it("from genesis when there is no base: a fresh lineage", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const r = reviseFromArtifacts(undefined, {
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.experience.parents).toEqual([]);
    expect(r.experience.versionHash).not.toBe("");
  });

  it("refuses artifacts that do not convert (the caller writes legacy-only)", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "unpinned-tool")!;
    const r = reviseFromArtifacts(undefined, {
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: INTENT,
      meta: META,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.findings.map((f) => f.code)).toContain("schema-unpinned");
  });
});
