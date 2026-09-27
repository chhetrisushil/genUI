import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../store/dashboards", () => ({
  getCheckpoint: vi.fn(),
  getHead: vi.fn(),
  getDashboard: vi.fn(),
}));
vi.mock("../store/shares", () => ({ getShare: vi.fn() }));

import * as store from "../store/dashboards";
import { getShare } from "../store/shares";
import { hydrateTarget } from "./hydrateTarget";

const ckpt = { id: "ck_1", dashboardId: "dash_1" } as store.CheckpointRecord;
const dash = { ownerId: "carol", currentCheckpointId: "ck_1" } as Awaited<
  ReturnType<typeof store.getDashboard>
>;

describe("hydrateTarget — which checkpoint a hydrate reads, whose it is, and whether it is the head", () => {
  beforeEach(() => {
    vi.mocked(store.getCheckpoint).mockResolvedValue(ckpt);
    vi.mocked(store.getHead).mockResolvedValue(ckpt);
    vi.mocked(store.getDashboard).mockResolvedValue(dash);
  });

  it("a share-token viewer reads the OWNER's dashboard (whose catalogue checks the contracts), read-only", async () => {
    vi.mocked(getShare).mockResolvedValue({
      mode: "live",
      checkpointId: "ck_1",
    } as Awaited<ReturnType<typeof getShare>>);
    const t = await hydrateTarget({ dashboardId: "ignored", shareToken: "tok" });
    expect(t).toEqual({ checkpoint: ckpt, dashboardOwner: "carol", isHead: false });
    // The owner is the checkpoint's dashboard's, never the (untrusted) body's dashboardId.
    expect(store.getDashboard).toHaveBeenCalledWith("dash_1");
  });

  it("an unknown or snapshot share is 404", async () => {
    vi.mocked(getShare).mockResolvedValue(undefined);
    await expect(hydrateTarget({ dashboardId: "d", shareToken: "x" })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("the head is the head; a historical checkpoint of another dashboard is 404", async () => {
    expect(await hydrateTarget({ dashboardId: "dash_1" })).toEqual({
      checkpoint: ckpt,
      dashboardOwner: "carol",
      isHead: true,
    });
    await expect(
      hydrateTarget({ dashboardId: "other", checkpointId: "ck_1" })
    ).rejects.toMatchObject({ status: 404 });
  });
});
