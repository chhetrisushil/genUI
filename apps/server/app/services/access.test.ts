import { describe, expect, it, vi } from "vitest";

// Mock the DB-backed stores + UserFacingError so access control is tested as pure
// logic (no Postgres, no app boot).
vi.mock("../store/dashboards");
vi.mock("../store/shares");
vi.mock("../store/shareVisits");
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

import { getDashboard } from "../store/dashboards";
import { recordShareVisit } from "../store/shareVisits";
import { getShare } from "../store/shares";
import { canComment, canEdit, canManage, canView, requireAccess, resolveAccess } from "./access";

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
});
