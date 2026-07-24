import type { RegionResolver } from "../domain/tools";

// ── Ephemeral region scope for EXTERNAL published-page viewers (NFR3) ─────────
// An external viewer verified from an embedding-app token is NOT a row in
// app.users, so its allowed regions can't come from the DB resolver — they come
// from the verified token. We stash them here keyed by an opaque, single-request
// viewer id ("ext:...") that becomes __user for the hydrate, so the global region
// resolver stays global and __user stays opaque (the regions never ride tool-call
// args). The public-hydrate handler registers a scope, runs the hydrate
// synchronously in the SAME request/process, then clears it; a TTL is the safety
// net for any early return.

const scopes = new Map<string, { regions: string[]; expiry: number }>();
const TTL_MS = 60_000;

export const EXTERNAL_VIEWER_PREFIX = "ext:";

export function isExternalViewer(userId: string | undefined): boolean {
  return typeof userId === "string" && userId.startsWith(EXTERNAL_VIEWER_PREFIX);
}

export function registerViewerScope(viewerId: string, regions: string[]): void {
  scopes.set(viewerId, { regions: [...regions], expiry: Date.now() + TTL_MS });
}

export function clearViewerScope(viewerId: string): void {
  scopes.delete(viewerId);
}

function viewerScopeRegions(viewerId: string): string[] {
  const hit = scopes.get(viewerId);
  if (hit === undefined) return [];
  if (hit.expiry <= Date.now()) {
    scopes.delete(viewerId);
    return [];
  }
  return hit.regions;
}

/** Wrap the base (app.users-backed) region resolver so external viewer ids resolve
 * from the ephemeral scope registry instead of the DB. An unregistered/expired
 * external id resolves to no regions (an empty page — least privilege). */
export function composeRegionResolver(base: RegionResolver): RegionResolver {
  return (userId) =>
    isExternalViewer(userId) ? Promise.resolve(viewerScopeRegions(userId as string)) : base(userId);
}
