import type { AccessLevel } from "@genui/shared";
import { getDashboard, getSnapshotScope } from "../store/dashboards";
import { recordShareVisit } from "../store/shareVisits";
import { getShare } from "../store/shares";
import { getUser } from "../store/users";
import { UserFacingError } from "./dashboards";

// Flow 2 access control. Before Flow 2, any logged-in user could reach any
// dashboard by id; now non-owners need a share link. Owners keep full access
// (so Flow 1 — always owner-on-own-dashboard — is unchanged).
//
//   owner  → everything
//   edit   → view + edit (refine, patch, remap, restore, fork, comment)
//   review → view + comment only
//   none   → 403

export async function resolveAccess(
  userId: string,
  dashboardId: string,
  shareToken?: string
): Promise<AccessLevel> {
  const dash = await getDashboard(dashboardId);
  if (!dash) return "none";
  if (dash.ownerId === userId) return "owner";
  if (shareToken !== undefined) {
    const share = await getShare(shareToken);
    if (share && share.dashboardId === dashboardId) {
      // A snapshot carries its sharer's region scope, and /api/shared/:token refuses a recipient
      // whose regions do not cover it. The token then grants NOTHING — no route, and no seat in
      // the live audience (whose agent panels carry live data). A legacy snapshot without a
      // recorded scope stays unrestricted, as /api/shared treats it.
      // The sharer is exempt from their own snapshot's scope, as /api/shared exempts them.
      if (
        share.mode === "snapshot" &&
        share.createdBy !== userId &&
        !(await coversSnapshot(userId, share.snapshotId))
      )
        return "none";
      // The recipient becomes part of this dashboard's live-event audience, at this link's level.
      await recordShareVisit(dashboardId, userId, shareToken);
      return share.mode === "snapshot" ? "review" : share.access;
    }
  }
  return "none";
}

/** Whether `userId`'s regions cover a snapshot's recorded scope (none recorded: yes). */
async function coversSnapshot(userId: string, snapshotId: string | undefined): Promise<boolean> {
  if (snapshotId === undefined) return true;
  const scope = await getSnapshotScope(snapshotId);
  if (scope === null || scope === undefined) return true;
  const mine = new Set((await getUser(userId))?.allowedRegions ?? []);
  return scope.every((r) => mine.has(r));
}

const RANK: Record<AccessLevel, number> = { none: 0, review: 1, edit: 2, owner: 3 };

export function canView(a: AccessLevel): boolean {
  return RANK[a] >= RANK.review;
}
export function canComment(a: AccessLevel): boolean {
  return RANK[a] >= RANK.review;
}
export function canEdit(a: AccessLevel): boolean {
  return RANK[a] >= RANK.edit;
}
export function canManage(a: AccessLevel): boolean {
  return a === "owner";
}

/**
 * Whether a request reads AS A VIEWER: it carries a share link and that link does not give the
 * user edit rights on its dashboard. A link that resolves to nothing (revoked, unknown, a
 * snapshot the user's regions do not cover) is a viewer too — fail closed. A request with no
 * share link is the user's own and is not a viewer.
 */
export async function isViewerRequest(userId: string, shareToken?: string): Promise<boolean> {
  if (shareToken === undefined) return false;
  const share = await getShare(shareToken);
  if (!share) return true;
  return !canEdit(await resolveAccess(userId, share.dashboardId, shareToken));
}

export function requireAccess(
  cond: boolean,
  message = "you don't have access to this dashboard"
): void {
  if (!cond) throw new UserFacingError(message, 403);
}
