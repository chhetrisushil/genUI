import type { HydrateRequest } from "@genui/shared";
import { UserFacingError } from "../errors";
import * as store from "../store/dashboards";
import { getShare } from "../store/shares";

/**
 * What a hydrate reads: a live share's checkpoint, a historical preview, or the head — with the
 * dashboard's OWNER (whose catalogue resolves the widgets' contracts, a user component's
 * included, whoever is viewing) and whether it is the live head (the only view that repairs).
 */
export async function hydrateTarget(
  req: Pick<HydrateRequest, "dashboardId" | "shareToken" | "checkpointId">
): Promise<{
  checkpoint: store.CheckpointRecord;
  dashboardOwner: string | undefined;
  isHead: boolean;
}> {
  let checkpoint: store.CheckpointRecord | undefined;
  let dashboardOwner: string | undefined;
  let isHead = false;
  if (req.shareToken !== undefined) {
    const share = await getShare(req.shareToken);
    if (!share || share.mode !== "live") throw new UserFacingError("share link not found", 404);
    checkpoint = await store.getCheckpoint(share.checkpointId);
    // A share is read-only (never the head, whatever it points at); its owner is its dashboard's.
    if (checkpoint) dashboardOwner = (await store.getDashboard(checkpoint.dashboardId))?.ownerId;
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
