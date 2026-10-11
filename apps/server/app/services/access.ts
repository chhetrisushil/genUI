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

/**
 * What a request may read of a dashboard: its access LEVEL plus, for a SNAPSHOT recipient, the one
 * checkpoint the link froze. Resolved ONCE per request (see `shareTokenFor`) and consulted by
 * EVERY route that serves dashboard content: a route that serves the live head, another
 * checkpoint, or per-dashboard live state must refuse (or serve `frozenCheckpointId`) whenever it
 * is set. The level alone cannot say it — a snapshot resolves to `review`, which a live review
 * link shares.
 */
export interface ResolvedAccess {
  level: AccessLevel;
  /** Set iff the caller reaches the dashboard through a snapshot link: ONLY this checkpoint is theirs. */
  frozenCheckpointId?: string;
}

/**
 * The ONE share-token precedence for a request: a body token (hydrate) outranks the
 * `X-Share-Token` header, which outranks `?share=`. Every route resolves its token here.
 */
export function shareTokenFor(
  headerOrQuery: string | undefined,
  bodyToken?: string
): string | undefined {
  return bodyToken ?? headerOrQuery;
}

export async function resolveAccess(
  userId: string,
  dashboardId: string,
  shareToken?: string
): Promise<AccessLevel> {
  return (await resolveShareAccess(userId, dashboardId, shareToken)).level;
}

export async function resolveShareAccess(
  userId: string,
  dashboardId: string,
  shareToken?: string
): Promise<ResolvedAccess> {
  const dash = await getDashboard(dashboardId);
  if (!dash) return { level: "none" };
  if (dash.ownerId === userId) return { level: "owner" };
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
        return { level: "none" };
      // The recipient becomes part of this dashboard's live-event audience, at this link's level.
      await recordShareVisit(dashboardId, userId, shareToken);
      return share.mode === "snapshot"
        ? { level: "review", frozenCheckpointId: share.checkpointId }
        : { level: share.access };
    }
  }
  return { level: "none" };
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

export function requireAccess(
  cond: boolean,
  message = "you don't have access to this dashboard"
): void {
  if (!cond) throw new UserFacingError(message, 403);
}

/**
 * How a route that lets a VIEWER read a dashboard treats a SNAPSHOT recipient (whose link froze
 * one checkpoint). Every such route states one; there is no default, so a new one cannot forget:
 *
 *  - "frozen-aware": the route serves content and MUST serve only `frozenCheckpointId` when
 *    `requireView` returns one (the head and every other checkpoint are the recipient's 404).
 *  - "refuse-frozen": the route serves live per-dashboard state (the head, live data, the agent
 *    surface, chat, experiments, the data-analyst agent): a snapshot recipient gets a 404.
 *  - "exempt-comments": user-authored review comments, not dashboard data. A reviewer comments
 *    on a snapshot as on any shared view, so a snapshot recipient keeps comment access.
 */
export type FrozenPolicy = "frozen-aware" | "refuse-frozen" | "exempt-comments";

/**
 * The ONE view gate for dashboard-reading routes (a guard test forbids a bare `canView` in the
 * router). 403 without view rights; 404 for a snapshot recipient on a "refuse-frozen" route.
 * Returns the frozen checkpoint id for the caller of a "frozen-aware" route to serve.
 */
export function requireView(
  resolved: ResolvedAccess,
  policy: FrozenPolicy,
  message?: string
): string | undefined {
  requireAccess(canView(resolved.level), message);
  if (policy === "refuse-frozen" && resolved.frozenCheckpointId !== undefined)
    throw new UserFacingError(message ?? "dashboard not found", 404);
  return resolved.frozenCheckpointId;
}
