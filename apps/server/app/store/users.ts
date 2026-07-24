import type { UserInfo } from "@genui/shared";
import { appDb } from "./db";

export async function getUser(id: string): Promise<UserInfo | undefined> {
  const { rows } = await appDb.query(
    "SELECT id, name, allowed_regions FROM app.users WHERE id = $1",
    [id]
  );
  const r = rows[0];
  return r ? { id: r.id, name: r.name, allowedRegions: r.allowed_regions } : undefined;
}

export async function listUsers(): Promise<UserInfo[]> {
  const { rows } = await appDb.query("SELECT id, name, allowed_regions FROM app.users ORDER BY id");
  return rows.map((r) => ({ id: r.id, name: r.name, allowedRegions: r.allowed_regions }));
}

/** RegionResolver for the MCP tool layer: unknown/absent user → no regions. */
export async function allowedRegions(userId: string | undefined): Promise<string[]> {
  if (userId === undefined) return [];
  const user = await getUser(userId);
  return user?.allowedRegions ?? [];
}

// A ReAct agent turn makes many tool calls in a few seconds, each of which
// re-resolves the caller's regions — an identical `app.users` query every time.
// Memoize with a short TTL so it's one lookup per burst, not one per tool call.
// TTL is kept small (≤ a run's duration) so a permissions change still propagates
// promptly; RBAC stays correct within any single run.
const RBAC_TTL_MS = Number(process.env.GENUI_RBAC_TTL_MS ?? 5000);

/** Wrap a region resolver with a per-user TTL cache. Absent user → [] (never
 * cached). Factored out so the caching is unit-testable without a DB. */
export function memoizeRegions(
  resolve: (userId: string) => Promise<string[]>,
  ttlMs: number
): (userId: string | undefined) => Promise<string[]> {
  const cache = new Map<string, { regions: string[]; expiry: number }>();
  return async (userId) => {
    if (userId === undefined) return [];
    const now = Date.now();
    const hit = cache.get(userId);
    if (hit !== undefined && hit.expiry > now) return hit.regions;
    const regions = await resolve(userId);
    cache.set(userId, { regions, expiry: now + ttlMs });
    return regions;
  };
}

/** TTL-memoized {@link allowedRegions}. Same contract (absent user → []). */
export const cachedAllowedRegions = memoizeRegions((id) => allowedRegions(id), RBAC_TTL_MS);

/** The stored password hash for a user, or undefined if none is set. */
export async function getPasswordHash(userId: string): Promise<string | undefined> {
  const { rows } = await appDb.query("SELECT password_hash FROM app.users WHERE id = $1", [userId]);
  return rows[0]?.password_hash ?? undefined;
}

export async function setPasswordHash(userId: string, hash: string): Promise<boolean> {
  const { rowCount } = await appDb.query("UPDATE app.users SET password_hash = $2 WHERE id = $1", [
    userId,
    hash,
  ]);
  return (rowCount ?? 0) > 0;
}
