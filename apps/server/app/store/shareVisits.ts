import type { AccessLevel, ShareAccess, ShareMode } from "@genui/shared";
import { appDb } from "./db";

// ── The audience of a dashboard's live events ───────────────────────────────
// A dashboard's SSE frames (chat, checkpoints, agent panels) reach its owner and the users who
// opened it through a share link — each at that link's level — and nobody else. A share grant
// is a token, not a user, so the user a token was used by is recorded here when access resolves
// through it; a revoked or expired link drops out through the join, never through this table.

/** Recently recorded (dashboard, user) → token, so a hot path writes once, not per request. */
const recorded = new Map<string, string>();
const MAX_RECORDED = 10_000;

/** Remember that `userId` reached `dashboardId` through share `token`. Idempotent; cheap. */
export async function recordShareVisit(
  dashboardId: string,
  userId: string,
  token: string
): Promise<void> {
  const key = `${dashboardId}\u0000${userId}`;
  if (recorded.get(key) === token) return;
  await appDb.query(
    `INSERT INTO app.share_visits (dashboard_id, user_id, token) VALUES ($1, $2, $3)
     ON CONFLICT (dashboard_id, user_id) DO UPDATE SET token = EXCLUDED.token, seen_at = now()`,
    [dashboardId, userId, token]
  );
  recorded.delete(key); // re-insert at the end: the Map's order is the eviction order
  recorded.set(key, token);
  if (recorded.size > MAX_RECORDED) recorded.delete(recorded.keys().next().value as string);
}

function levelOf(mode: ShareMode, access: ShareAccess): AccessLevel {
  return mode === "snapshot" ? "review" : access;
}

/**
 * Each of `userIds` that may see `dashboardId`'s live events, with its level: the owner, and a
 * user who reached it through a share link that is still live. Anyone else is absent.
 */
export async function audienceOf(
  dashboardId: string,
  userIds: readonly string[]
): Promise<Map<string, AccessLevel>> {
  const out = new Map<string, AccessLevel>();
  if (userIds.length === 0) return out;
  const { rows: owners } = await appDb.query<{ owner_id: string }>(
    "SELECT owner_id FROM app.dashboards WHERE id = $1",
    [dashboardId]
  );
  const owner = owners[0]?.owner_id;
  if (owner === undefined) return out;
  const { rows } = await appDb.query<{ user_id: string; mode: ShareMode; access: ShareAccess }>(
    `SELECT v.user_id, s.mode, s.access
       FROM app.share_visits v
       JOIN app.share_links s ON s.token = v.token AND s.dashboard_id = v.dashboard_id
      WHERE v.dashboard_id = $1 AND v.user_id = ANY($2)
        AND (s.expires_at IS NULL OR s.expires_at > now())`,
    [dashboardId, [...userIds]]
  );
  for (const r of rows) out.set(r.user_id, levelOf(r.mode, r.access ?? "review"));
  if (userIds.includes(owner)) out.set(owner, "owner");
  return out;
}
