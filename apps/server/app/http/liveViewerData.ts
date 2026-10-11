import type { CanonicalDataShape } from "@genui/shared";
import { UserFacingError } from "../errors";
import type { ResolvedAccess } from "../services/access";
import * as svc from "../services/dashboards";
import type * as store from "../store/dashboards";

/** The A2UI view's data for a LIVE viewer: the checkpoint's providers run as them. Kept out of the
 * route body on purpose — a frozen-aware route (snapshotGuard.test.ts) may name no hydrate call,
 * so a snapshot recipient (whose data is the stored snapshot's) cannot reach live data by editing
 * the route. It takes the RESOLVED access and fails closed: a snapshot recipient's access throws,
 * whatever the caller did. The guard also names it a live-data call, allowed only in the
 * non-frozen branch of a frozen-aware route. */
export function liveViewerData(
  resolved: ResolvedAccess,
  head: store.CheckpointRecord,
  userId: string
): Promise<Record<string, CanonicalDataShape>> {
  if (resolved.frozenCheckpointId !== undefined)
    throw new UserFacingError("dashboard not found", 404);
  return svc.hydrateAll(head, userId);
}
