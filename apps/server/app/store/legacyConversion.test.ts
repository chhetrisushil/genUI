import type { Experience } from "@loom-ui/core";
import { putExperience, seal } from "@loom-ui/core/log";
import { InMemoryContentStore } from "@loom/plugin-content";
import { describe, expect, it } from "vitest";
import { canonicalExperience } from "../experience/canonical";
import { artifactsToExperience, blockingFindings } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { type Conversion, persistConversion } from "./legacyConversion";

/** Every object's keys in REVERSE order at every depth: what a JSONB round trip does to a record. */
function reversed(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reversed);
  if (typeof v === "object" && v !== null)
    return Object.fromEntries(
      Object.entries(v)
        .reverse()
        .map(([k, x]) => [k, reversed(x)])
    );
  return v;
}

describe("persistConversion — one byte layout per Experience", () => {
  it("stores the converted Experience at the address putExperience gives the same Experience", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const r = artifactsToExperience({
      dashboardId: "dash_1",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    if (r.experience === undefined || blockingFindings(r.findings).length > 0)
      throw new Error("fixture did not convert");
    // The conversion arrives with its keys in a NON-canonical order (as one read back from JSONB).
    const experience = seal(reversed(r.experience) as Experience);
    const conversion = {
      ok: true,
      experience,
      fields: {},
      scripts: new Map(),
      findings: [],
    } as unknown as Extract<Conversion, { ok: true }>;

    const queries: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 };
      },
    };
    await persistConversion(db as never, { id: "cp", dashboard_id: "dash_1" }, conversion);

    const versionInsert = queries.find((q) => q.sql.includes("app.experience_versions"));
    const stored = versionInsert?.params[2];
    // What putVersion would store for the same Experience (canonical layout).
    const expected = await putExperience(
      new InMemoryContentStore(),
      canonicalExperience(experience)
    );
    expect(expected.ok).toBe(true);
    expect(stored).toBe(expected.ok ? expected.ref.__loomContent : undefined);
    // Control: the plain (non-canonical) layout would have landed elsewhere.
    const plain = await putExperience(new InMemoryContentStore(), experience);
    expect(plain.ok && stored !== plain.ref.__loomContent).toBe(true);
  });
});
