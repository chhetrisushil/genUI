import type { AccessLevel, HydrateRequest } from "@genui/shared";
import { UserFacingError } from "../errors";
import * as store from "../store/dashboards";
import { getShare } from "../store/shares";

/**
 * What a hydrate reads: a live share's checkpoint, a historical preview, or the head — with the
 * dashboard's OWNER (whose catalogue resolves the widgets' contracts, a user component's
 * included, whoever is viewing) and whether it is the live head (the only view that repairs).
 */
export async function hydrateTarget(
  req: Pick<HydrateRequest, "dashboardId" | "shareToken" | "checkpointId">,
  /**
   * The checkpoint the caller's SNAPSHOT link froze (from the request's resolved access, however
   * the token arrived: body, header or query). When set it is the ONLY target: the head and any
   * other checkpoint are 404, and a body token is moot.
   */
  frozenCheckpointId?: string
): Promise<{
  checkpoint: store.CheckpointRecord;
  dashboardOwner: string | undefined;
  isHead: boolean;
}> {
  let checkpoint: store.CheckpointRecord | undefined;
  let dashboardOwner: string | undefined;
  let isHead = false;
  if (frozenCheckpointId !== undefined) {
    if (req.checkpointId !== undefined && req.checkpointId !== frozenCheckpointId)
      throw new UserFacingError("checkpoint not found", 404);
    checkpoint = await store.getCheckpoint(frozenCheckpointId);
    if (checkpoint && checkpoint.dashboardId !== req.dashboardId) checkpoint = undefined;
    const dash = await store.getDashboard(req.dashboardId);
    dashboardOwner = dash?.ownerId;
    isHead = dash?.currentCheckpointId === frozenCheckpointId;
  } else if (req.shareToken !== undefined) {
    const share = await getShare(req.shareToken);
    if (!share || share.mode !== "live") throw new UserFacingError("share link not found", 404);
    // A token opens ITS dashboard only. The route resolved the caller's access against the
    // requested dashboardId; a token of another dashboard beside it is refused, or an owner of
    // one dashboard could load — and repair — another with a review token (confused deputy).
    if (share.dashboardId !== req.dashboardId)
      throw new UserFacingError("you don't have access to this dashboard", 403);
    checkpoint = await store.getCheckpoint(share.checkpointId);
    // Its owner is its dashboard's (never the untrusted body's dashboardId). Whether it is the
    // head is a fact; whether this load may REPAIR is `repairsOnLoad`'s, from the caller's access.
    if (checkpoint) {
      const dash = await store.getDashboard(checkpoint.dashboardId);
      dashboardOwner = dash?.ownerId;
      isHead = dash?.currentCheckpointId === checkpoint.id;
    }
  } else if (req.checkpointId !== undefined) {
    // Historical checkpoint preview from the history scrubber.
    checkpoint = await store.getCheckpoint(req.checkpointId);
    if (checkpoint && checkpoint.dashboardId !== req.dashboardId) checkpoint = undefined;
    const dash = await store.getDashboard(req.dashboardId);
    dashboardOwner = dash?.ownerId;
    isHead = dash?.currentCheckpointId === req.checkpointId;
  } else {
    checkpoint = await store.getHead(req.dashboardId);
    dashboardOwner = (await store.getDashboard(req.dashboardId))?.ownerId;
    isHead = true;
  }
  if (!checkpoint) throw new UserFacingError("dashboard not found", 404);
  return { checkpoint, dashboardOwner, isHead };
}

/**
 * Whether a hydrate may REPAIR durably (Decision 12, binding ruling): only a load of the head
 * by a caller who may edit it — the owner, or a live edit share. The ONE place this is decided,
 * from the caller's RESOLVED access (never from which field carried a share token). Every other
 * load — a checkpoint preview, any review or snapshot share, a public page (even of the head),
 * any other viewer — reports drift and proceeds, and writes nothing.
 */
export function repairsOnLoad(level: AccessLevel, isHead: boolean): boolean {
  return isHead && (level === "owner" || level === "edit");
}
