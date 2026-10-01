// apps/server/app/services/writeCheckpoint.test.ts
import { contentAddress } from "@loom/plugin-content";
import { describe, expect, it, vi } from "vitest";

// DB-free: nothing may reach the store when the reverse projection is refused.
vi.mock("../store/dashboards", () => ({ saveCheckpoint: vi.fn(), getCheckpoint: vi.fn() }));
vi.mock("../store/experiences", () => ({ getVersion: vi.fn(), putVersion: vi.fn() }));

import { artifactsToExperience } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { saveCheckpoint } from "../store/dashboards";
import { scripts } from "../wiring";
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

  it("releases the script blobs it put before refusing (nothing else would ever collect them)", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const fwd = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    const source = "(() => 'orphan candidate')()";
    const released = vi.spyOn(scripts, "delete");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      writeCheckpoint({
        dashboardId: "d",
        ownerId: "alice",
        kind: "visual",
        label: "edit",
        experience: fwd.experience!,
        fields: fwd.fields,
        scripts: new Map([["ref", source]]),
      })
    ).rejects.toBeInstanceOf(LegacyProjectionBlocked);
    const address = contentAddress(new TextEncoder().encode(source));
    expect(released).toHaveBeenCalledWith(expect.objectContaining({ __loomContent: address }));
    expect(await scripts.get({ __loomContent: address })).toBeNull();
    released.mockRestore();
    warn.mockRestore();
  });

  it("a failed checkpoint write (e.g. a lost head race) also releases the script blobs, and rethrows the write's own error", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const fwd = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    const source = "(() => 'lost the race')()";
    const race = Object.assign(new Error("head moved"), { status: 409 });
    vi.mocked(saveCheckpoint).mockRejectedValueOnce(race);
    const released = vi.spyOn(scripts, "delete");
    await expect(
      writeCheckpoint({
        dashboardId: "d",
        ownerId: "alice",
        kind: "visual",
        label: "edit",
        experience: fwd.experience!,
        fields: fwd.fields,
        scripts: new Map([["ref", source]]),
        // Skip the reverse projection: this test is about the store write failing.
        legacy: { layout: fx.layout, manifest: fx.manifest },
      })
    ).rejects.toBe(race);
    const address = contentAddress(new TextEncoder().encode(source));
    expect(released).toHaveBeenCalledWith(expect.objectContaining({ __loomContent: address }));
    released.mockRestore();
  });

  it("a release that fails is logged and the 422 is still what the caller gets", async () => {
    const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
    const fwd = artifactsToExperience({
      dashboardId: "d",
      ownerId: "alice",
      layout: fx.layout,
      manifest: fx.manifest,
      intent: { objective: "x", source: "user" },
      meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
    });
    const released = vi.spyOn(scripts, "delete").mockRejectedValue(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      writeCheckpoint({
        dashboardId: "d",
        ownerId: "alice",
        kind: "visual",
        label: "edit",
        experience: fwd.experience!,
        fields: fwd.fields,
        scripts: new Map([["ref", "(() => 1)()"]]),
      })
    ).rejects.toMatchObject({ status: 422 });
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("could not release script blob"))
    ).toBe(true);
    released.mockRestore();
    warn.mockRestore();
  });
});
