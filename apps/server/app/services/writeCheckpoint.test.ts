// apps/server/app/services/writeCheckpoint.test.ts
import { contentAddress } from "@loom/plugin-content";
import { afterEach, describe, expect, it, vi } from "vitest";

// DB-free: the store is mocked, so what reaches it (and what does not) is observable.
vi.mock("../store/dashboards", () => ({ saveCheckpoint: vi.fn(), getCheckpoint: vi.fn() }));
vi.mock("../store/experiences", () => ({ getVersion: vi.fn(), putVersion: vi.fn() }));

import { artifactsToExperience } from "../experience/convert";
import { legacyFixtures } from "../experience/fixtures.test-support";
import { saveCheckpoint } from "../store/dashboards";
import { scripts } from "../wiring";
import { writeCheckpoint } from "./experience";

async function fixture() {
  const fx = (await legacyFixtures()).find((f) => f.name === "offline-plan")!;
  const fwd = artifactsToExperience({
    dashboardId: "d",
    ownerId: "alice",
    layout: fx.layout,
    manifest: fx.manifest,
    intent: { objective: "x", source: "user" },
    meta: { author: "alice", createdAt: "2026-09-23T00:00:00Z", sourceKind: "t" },
  });
  return { experience: fwd.experience!, fields: fwd.fields };
}

afterEach(() => vi.mocked(saveCheckpoint).mockReset());

describe("writeCheckpoint - one sealed version, no legacy projection (6.3 D1b)", () => {
  it("hands the store the sealed Experience and the fields and NOTHING of the legacy columns", async () => {
    const { experience, fields } = await fixture();
    vi.mocked(saveCheckpoint).mockResolvedValueOnce({
      id: "ckpt_1",
      seq: 0,
      kind: "visual",
      label: "edit",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    // A QuickJS-reshaped provider whose script nothing supplied used to be REFUSED here (the
    // reverse projection could not carry it, `script-missing`, 422). There is no projection now:
    // the write goes through, with exactly the new-format inputs.
    const w = await writeCheckpoint({
      dashboardId: "d",
      ownerId: "alice",
      kind: "visual",
      label: "edit",
      experience,
      fields,
    });
    expect(w.info.id).toBe("ckpt_1");
    const arg = vi.mocked(saveCheckpoint).mock.calls[0]?.[0] as unknown as Record<string, unknown>;
    expect(arg.experience).toMatchObject({ experienceId: experience.experienceId });
    expect(arg.fields).toEqual(fields);
    expect("layout" in arg).toBe(false);
    expect("manifest" in arg).toBe(false);
  });

  it("a failed checkpoint write (e.g. a lost head race) releases the script blobs it put, and rethrows the write's own error", async () => {
    const { experience, fields } = await fixture();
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
        experience,
        fields,
        scripts: new Map([["ref", source]]),
      })
    ).rejects.toBe(race);
    const address = contentAddress(new TextEncoder().encode(source));
    expect(released).toHaveBeenCalledWith(expect.objectContaining({ __loomContent: address }));
    expect(await scripts.get({ __loomContent: address })).toBeNull();
    released.mockRestore();
  });

  it("a release that fails is logged and the write's own error is still what the caller gets", async () => {
    const { experience, fields } = await fixture();
    const race = Object.assign(new Error("head moved"), { status: 409 });
    vi.mocked(saveCheckpoint).mockRejectedValueOnce(race);
    const released = vi.spyOn(scripts, "delete").mockRejectedValue(new Error("db down"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(
      writeCheckpoint({
        dashboardId: "d",
        ownerId: "alice",
        kind: "visual",
        label: "edit",
        experience,
        fields,
        scripts: new Map([["ref", "(() => 1)()"]]),
      })
    ).rejects.toBe(race);
    expect(
      warn.mock.calls.some((c) => String(c[0]).includes("could not release script blob"))
    ).toBe(true);
    released.mockRestore();
    warn.mockRestore();
  });
});
