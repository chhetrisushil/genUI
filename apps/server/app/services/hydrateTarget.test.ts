import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../store/dashboards", () => ({
  getCheckpoint: vi.fn(),
  getHead: vi.fn(),
  getDashboard: vi.fn(),
}));
vi.mock("../store/shares", () => ({ getShare: vi.fn() }));

import * as store from "../store/dashboards";
import { getShare } from "../store/shares";
import { hydrateTarget, repairsOnLoad } from "./hydrateTarget";

const ckpt = { id: "ck_1", dashboardId: "dash_1" } as store.CheckpointRecord;
const dash = { ownerId: "carol", currentCheckpointId: "ck_1" } as Awaited<
  ReturnType<typeof store.getDashboard>
>;

describe("hydrateTarget — which checkpoint a hydrate reads, whose it is, and whether it is the head", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(store.getCheckpoint).mockResolvedValue(ckpt);
    vi.mocked(store.getHead).mockResolvedValue(ckpt);
    vi.mocked(store.getDashboard).mockResolvedValue(dash);
  });

  it("a share-token viewer reads the OWNER's dashboard (whose catalogue checks the contracts); whether it is the head is a FACT, not a rights decision", async () => {
    vi.mocked(getShare).mockResolvedValue({
      mode: "live",
      dashboardId: "dash_1",
      checkpointId: "ck_1",
    } as Awaited<ReturnType<typeof getShare>>);
    const t = await hydrateTarget({ dashboardId: "dash_1", shareToken: "tok" });
    // ck_1 is the current head; whether this load may REPAIR is repairsOnLoad's call.
    expect(t).toEqual({ checkpoint: ckpt, dashboardOwner: "carol", isHead: true });
    // The owner is the checkpoint's dashboard's (which must be the requested one).
    expect(store.getDashboard).toHaveBeenCalledWith("dash_1");
  });

  // A share token opens ITS dashboard only. The route resolves access against the body's
  // dashboardId, so a token of dashboard A beside the id of B (which the caller may own) must be
  // refused — or an owner of B would repair A with A's review token.
  it("a share whose dashboard is not the requested dashboard is 403", async () => {
    vi.mocked(getShare).mockResolvedValue({
      mode: "live",
      dashboardId: "dash_1",
      checkpointId: "ck_1",
    } as Awaited<ReturnType<typeof getShare>>);
    await expect(
      hydrateTarget({ dashboardId: "dash_owned_elsewhere", shareToken: "tok" })
    ).rejects.toMatchObject({ status: 403 });
  });

  it("an unknown or snapshot share is 404", async () => {
    vi.mocked(getShare).mockResolvedValue(undefined);
    await expect(hydrateTarget({ dashboardId: "d", shareToken: "x" })).rejects.toMatchObject({
      status: 404,
    });
  });

  // A snapshot recipient's resolved access freezes the target, whichever carrier brought the token.
  it("a frozen checkpoint is the ONLY target: not the head, and any other checkpointId is 404", async () => {
    const frozen = { id: "ck_old", dashboardId: "dash_1" } as store.CheckpointRecord;
    vi.mocked(store.getCheckpoint).mockImplementation(async (id: string) =>
      id === "ck_old" ? frozen : ckpt
    );
    const t = await hydrateTarget({ dashboardId: "dash_1" }, "ck_old");
    expect(t.checkpoint).toBe(frozen);
    expect(t.isHead).toBe(false);
    expect(store.getHead).not.toHaveBeenCalled();
    // naming the head, or anything else, beside the frozen one is refused
    await expect(
      hydrateTarget({ dashboardId: "dash_1", checkpointId: "ck_1" }, "ck_old")
    ).rejects.toMatchObject({ status: 404 });
    // the frozen checkpoint belongs to the requested dashboard
    await expect(hydrateTarget({ dashboardId: "other" }, "ck_old")).rejects.toMatchObject({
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

// Decision 12 (binding ruling): a load repairs durably ONLY when it reads the head AND the
// caller may edit (the owner, or a live edit share) — decided from the RESOLVED access, never
// from which field carried a share token. Everything else is report-and-proceed.
describe("repairsOnLoad", () => {
  it("repairs the head for the owner and an editor", () => {
    expect(repairsOnLoad("owner", true)).toBe(true);
    expect(repairsOnLoad("edit", true)).toBe(true);
  });
  it("never repairs for a viewer (review/snapshot share, public page) or a stranger", () => {
    for (const level of ["review", "none"] as const) expect(repairsOnLoad(level, true)).toBe(false);
  });
  it("never repairs a checkpoint that is not the head, whoever asks", () => {
    for (const level of ["owner", "edit", "review", "none"] as const)
      expect(repairsOnLoad(level, false)).toBe(false);
  });
});
