// apps/server/app/services/writeCheckpoint.test.ts
import { describe, expect, it, vi } from "vitest";

// DB-free: nothing may reach the store when the reverse projection is refused.
vi.mock("../store/dashboards", () => ({ saveCheckpoint: vi.fn(), getCheckpoint: vi.fn() }));
vi.mock("../store/experiences", () => ({ getVersion: vi.fn(), putVersion: vi.fn() }));

import { artifactsToExperience } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { saveCheckpoint } from "../store/dashboards";
import { LEGACY_PROJECTION_BLOCKED, LegacyProjectionBlocked, writeCheckpoint } from "./experience";

describe("writeCheckpoint — the dual-write gate", () => {
  it("refuses (422, user-facing) an Experience the legacy columns cannot carry, and writes nothing", async () => {
    // A QuickJS provider whose script the store cannot supply (nothing was put in this test):
    // the legacy manifest cannot carry the reshaping (`script-missing`).
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const fwd = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    expect(fwd.experience).toBeDefined();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = writeCheckpoint({
      dashboardId: "d",
      ownerId: "alice",
      kind: "visual",
      label: "edit",
      experience: fwd.experience!,
      fields: fwd.fields,
    });
    await expect(write).rejects.toBeInstanceOf(LegacyProjectionBlocked);
    await expect(write).rejects.toMatchObject({ status: 422, message: LEGACY_PROJECTION_BLOCKED });
    // The message is for the user; the finding (which names steps) is for the server log.
    expect(LEGACY_PROJECTION_BLOCKED).not.toMatch(/script|step|OPQ_|sha256/);
    expect(String(warn.mock.calls[0]?.[0])).toContain("script-missing");
    expect(saveCheckpoint).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
