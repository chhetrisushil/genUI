import type { Experience } from "@loom-ui/core";
import { encodeValue, putExperience, seal } from "@loom-ui/core/log";
import { InMemoryContentStore } from "@loom/plugin-content";
import { describe, expect, it } from "vitest";
import { canonicalExperience } from "./canonical";
import { artifactsToExperience, blockingFindings } from "./convert";
import { legacyFixtures } from "./fixtures.test-support";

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

async function head(): Promise<Experience> {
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
  return r.experience;
}

describe("canonicalExperience — one address per version", () => {
  it("the version hash ignores key order but the plain content address does not (what the guard is for)", async () => {
    const exp = await head();
    const shuffled = reversed(exp) as Experience;
    expect(seal(shuffled).versionHash).toBe(seal(exp).versionHash);
    expect(encodeValue(seal(shuffled))).not.toEqual(encodeValue(seal(exp)));
  });

  it("lays every key order out as the same bytes, which putExperience stores at one address", async () => {
    const exp = await head();
    const a = canonicalExperience(exp);
    const b = canonicalExperience(reversed(exp) as Experience);
    expect(encodeValue(seal(a))).toEqual(encodeValue(seal(b)));
    const store = new InMemoryContentStore();
    const pa = await putExperience(store, a);
    const pb = await putExperience(store, b);
    expect(pa.ok && pb.ok).toBe(true);
    if (pa.ok && pb.ok) expect(pa.ref.__loomContent).toBe(pb.ref.__loomContent);
  });

  it("is idempotent and keeps arrays in order", async () => {
    const exp = await head();
    const once = canonicalExperience(exp);
    expect(canonicalExperience(once)).toEqual(once);
    expect(once.root).toEqual(JSON.parse(JSON.stringify(exp.root)));
  });
});
