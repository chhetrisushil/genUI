import { describe, expect, it, vi } from "vitest";

// Mock the DB-backed stores + UserFacingError so access control is tested as pure
// logic (no Postgres, no app boot).
vi.mock("../store/dashboards");
vi.mock("../store/shares");
vi.mock("../store/shareVisits");
vi.mock("../store/users");
vi.mock("./dashboards", () => ({
  UserFacingError: class UserFacingError extends Error {
    constructor(
      message: string,
      readonly status: number
    ) {
      super(message);
    }
  },
}));

import { getDashboard, getSnapshotScope } from "../store/dashboards";
import { recordShareVisit } from "../store/shareVisits";
import { getShare } from "../store/shares";
import { getUser } from "../store/users";
import {
  canComment,
  canEdit,
  canManage,
  canView,
  requireAccess,
  requireView,
  resolveAccess,
  resolveShareAccess,
  shareTokenFor,
} from "./access";

const asDash = (over: Record<string, unknown>) =>
  over as unknown as Awaited<ReturnType<typeof getDashboard>>;
const asShare = (over: Record<string, unknown>) =>
  over as unknown as Awaited<ReturnType<typeof getShare>>;

describe("access predicates (RBAC ranks)", () => {
  it("canView / canComment allow review and above, deny none", () => {
    for (const lvl of ["review", "edit", "owner"] as const) {
      expect(canView(lvl)).toBe(true);
      expect(canComment(lvl)).toBe(true);
    }
    expect(canView("none")).toBe(false);
    expect(canComment("none")).toBe(false);
  });

  it("canEdit allows edit and owner, denies review and none", () => {
    expect(canEdit("owner")).toBe(true);
    expect(canEdit("edit")).toBe(true);
    expect(canEdit("review")).toBe(false);
    expect(canEdit("none")).toBe(false);
  });

  it("canManage is owner-only", () => {
    expect(canManage("owner")).toBe(true);
    for (const lvl of ["edit", "review", "none"] as const) expect(canManage(lvl)).toBe(false);
  });

  it("requireAccess throws a 403 only when the condition is false", () => {
    expect(() => requireAccess(true)).not.toThrow();
    try {
      requireAccess(false);
      throw new Error("should have thrown");
    } catch (e) {
      expect((e as { status: number }).status).toBe(403);
    }
  });
});

describe("resolveAccess", () => {
  it("returns none for a missing dashboard", async () => {
    vi.mocked(getDashboard).mockResolvedValue(undefined);
    expect(await resolveAccess("alice", "dash_x")).toBe("none");
  });

  it("returns owner when the user owns the dashboard", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    expect(await resolveAccess("alice", "dash_1")).toBe("owner");
  });

  it("returns none for a non-owner with no share token", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    expect(await resolveAccess("bob", "dash_1")).toBe("none");
  });

  it("grants review for a matching snapshot share", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "snapshot", access: "edit" })
    );
    expect(await resolveAccess("bob", "dash_1", "tok")).toBe("review"); // snapshot caps at review
  });

  it("grants the share's access for a matching live share", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "live", access: "edit" })
    );
    expect(await resolveAccess("bob", "dash_1", "tok")).toBe("edit");
    // The recipient joins the dashboard's live-event audience (sse `pushDashboardEvent`).
    expect(recordShareVisit).toHaveBeenCalledWith("dash_1", "bob", "tok");
  });

  it("returns none when the share is for a different dashboard (IDOR guard)", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_OTHER", mode: "live", access: "edit" })
    );
    expect(await resolveAccess("bob", "dash_1", "tok")).toBe("none");
  });

  // A snapshot carries its sharer's region scope; /api/shared/:token refuses a recipient whose
  // regions do not cover it. The token must grant nothing else either — no route, and no seat in
  // the dashboard's live audience (whose agent panels carry live data).
  it("a snapshot share whose region scope the recipient does not cover grants nothing and records no visit", async () => {
    vi.mocked(recordShareVisit).mockClear();
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "snapshot", access: "review", snapshotId: "snap_1" })
    );
    vi.mocked(getSnapshotScope).mockResolvedValue(["NA", "EMEA"]);
    vi.mocked(getUser).mockResolvedValue({ id: "bob", name: "Bob", allowedRegions: ["EMEA"] });
    expect(await resolveAccess("bob", "dash_1", "tok")).toBe("none");
    expect(recordShareVisit).not.toHaveBeenCalled();

    vi.mocked(getUser).mockResolvedValue({
      id: "bob",
      name: "Bob",
      allowedRegions: ["NA", "EMEA"],
    });
    expect(await resolveAccess("bob", "dash_1", "tok")).toBe("review");
    expect(recordShareVisit).toHaveBeenCalledWith("dash_1", "bob", "tok");
  });

  it("a snapshot without a recorded scope (legacy) stays unrestricted", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "snapshot", access: "review", snapshotId: "snap_1" })
    );
    vi.mocked(getSnapshotScope).mockResolvedValue(null);
    expect(await resolveAccess("bob", "dash_1", "tok")).toBe("review");
  });

  it("the sharer is exempt from their own snapshot's region scope (as /api/shared exempts them)", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({
        dashboardId: "dash_1",
        mode: "snapshot",
        access: "review",
        snapshotId: "snap_1",
        createdBy: "carol",
      })
    );
    vi.mocked(getSnapshotScope).mockResolvedValue(["NA", "EMEA"]);
    vi.mocked(getUser).mockResolvedValue({ id: "carol", name: "Carol", allowedRegions: [] });
    expect(await resolveAccess("carol", "dash_1", "tok")).toBe("review");
    expect(await resolveAccess("dave", "dash_1", "tok")).toBe("none");
  });
});

describe("the snapshot constraint rides on the resolved access", () => {
  it("a snapshot recipient resolves to review WITH the frozen checkpoint; a live review link does not", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "snapshot", checkpointId: "ck_frozen" })
    );
    expect(await resolveShareAccess("bob", "dash_1", "tok")).toEqual({
      level: "review",
      frozenCheckpointId: "ck_frozen",
    });
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "live", access: "review" })
    );
    expect(await resolveShareAccess("bob", "dash_1", "tok")).toEqual({ level: "review" });
  });

  it("the owner is never frozen, even holding a snapshot token", async () => {
    vi.mocked(getDashboard).mockResolvedValue(asDash({ ownerId: "alice" }));
    vi.mocked(getShare).mockResolvedValue(
      asShare({ dashboardId: "dash_1", mode: "snapshot", checkpointId: "ck_frozen" })
    );
    expect(await resolveShareAccess("alice", "dash_1", "tok")).toEqual({ level: "owner" });
  });

  it("one precedence: a body token outranks the header/query one", () => {
    expect(shareTokenFor("hdr", "body")).toBe("body");
    expect(shareTokenFor("hdr")).toBe("hdr");
    expect(shareTokenFor(undefined)).toBeUndefined();
  });

  it("requireView: refuse-frozen is a 404 for a snapshot recipient, frozen-aware hands back the id, no view is 403", () => {
    const frozen = { level: "review", frozenCheckpointId: "ck_frozen" } as const;
    expect(() => requireView(frozen, "refuse-frozen")).toThrow(
      expect.objectContaining({ status: 404 })
    );
    expect(requireView(frozen, "frozen-aware")).toBe("ck_frozen");
    expect(requireView(frozen, "exempt-comments")).toBe("ck_frozen");
    expect(requireView({ level: "review" }, "refuse-frozen")).toBeUndefined();
    expect(() => requireView({ level: "none" }, "frozen-aware")).toThrow(
      expect.objectContaining({ status: 403 })
    );
  });
});
