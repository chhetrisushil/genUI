import type { AccessLevel } from "@genui/shared";
import { getDashboard } from "../store/dashboards";
import { recordShareVisit } from "../store/shareVisits";
import { getShare } from "../store/shares";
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
      // The recipient becomes part of this dashboard's live-event audience, at this link's level.
      await recordShareVisit(dashboardId, userId, shareToken);
      return share.mode === "snapshot" ? "review" : share.access;
    }
  }
  return "none";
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

export function requireAccess(
  cond: boolean,
  message = "you don't have access to this dashboard"
): void {
  if (!cond) throw new UserFacingError(message, 403);
}
