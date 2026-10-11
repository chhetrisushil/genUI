import type { AccessLevel, ShareAccess, ShareMode } from "@genui/shared";
import { appDb } from "./db";

// ── The audience of a dashboard's live events ───────────────────────────────
// A dashboard's SSE frames (chat, checkpoints, agent panels) reach its owner and the users who
// opened it through a share link — each at that link's level — and nobody else. A share grant
// is a token, not a user, so each (user, token) a user reached the dashboard through is recorded
// here (`app.share_recipients`) when access resolves through it. A user's level is the MOST
// privileged of their links that are still live: revisiting an old review link never demotes a
// co-author, and revoking one link leaves the others. A row goes with its link (revoke), its user
// and its dashboard (FK cascades); an expired link drops out through the join.

/** Recently recorded (dashboard, user, token) triples, so a hot path writes once, not per
 * request. Bounded; the Set's insertion order is the eviction order. */
const recorded = new Set<string>();
const MAX_RECORDED = 10_000;

/** Remember that `userId` reached `dashboardId` through share `token`. Idempotent; cheap. */
export async function recordShareVisit(
  dashboardId: string,
  userId: string,
  token: string
): Promise<void> {
  const key = `${dashboardId}\u0000${userId}\u0000${token}`;
  if (recorded.has(key)) return;
  await appDb.query(
    `INSERT INTO app.share_recipients (dashboard_id, user_id, token) VALUES ($1, $2, $3)
     ON CONFLICT (dashboard_id, user_id, token) DO UPDATE SET seen_at = now()`,
    [dashboardId, userId, token]
  );
  recorded.add(key);
  if (recorded.size > MAX_RECORDED) recorded.delete(recorded.values().next().value as string);
}

/** Forget every recipient of `token` (its link was revoked). The FK cascade does the same on
 * delete; this also clears the hot-path cache so a re-created link records afresh. */
export function forgetToken(token: string): void {
  for (const key of recorded) if (key.endsWith(`\u0000${token}`)) recorded.delete(key);
}

function levelOf(mode: ShareMode, access: ShareAccess): AccessLevel {
  return mode === "snapshot" ? "review" : access;
}

const RANK: Record<AccessLevel, number> = { none: 0, review: 1, edit: 2, owner: 3 };

/** One audience member: its level and whether EVERY seat it holds is a snapshot link's (a frozen
 * recipient: it may receive no live frame; a live link of any level lifts that). */
export interface Seat {
  level: AccessLevel;
  frozen: boolean;
}

/**
 * Each of `userIds` that may see `dashboardId`'s live events, with its level: the owner, and a
 * user who reached it through a share link that is still live — at the most privileged such
 * link. Anyone else is absent. A seat held ONLY through snapshot links is marked `frozen`.
 */
export async function audienceOf(
  dashboardId: string,
  userIds: readonly string[]
): Promise<Map<string, Seat>> {
  const out = new Map<string, Seat>();
  if (userIds.length === 0) return out;
  const { rows: owners } = await appDb.query<{ owner_id: string }>(
    "SELECT owner_id FROM app.dashboards WHERE id = $1",
    [dashboardId]
  );
  const owner = owners[0]?.owner_id;
  if (owner === undefined) return out;
  const { rows } = await appDb.query<{ user_id: string; mode: ShareMode; access: ShareAccess }>(
    // A snapshot seat is re-checked HERE, at every fan-out, not only when it was taken: the
    // snapshot's region scope must still be covered by the recipient's regions (the sharer and
    // a legacy snapshot without a scope are exempt, as /api/shared and resolveAccess treat
    // them), so a recipient whose regions were narrowed loses the seat.
    `SELECT v.user_id, s.mode, s.access
       FROM app.share_recipients v
       JOIN app.share_links s ON s.token = v.token AND s.dashboard_id = v.dashboard_id
       JOIN app.users u ON u.id = v.user_id
       LEFT JOIN app.snapshots sn ON sn.id = s.snapshot_id
      WHERE v.dashboard_id = $1 AND v.user_id = ANY($2)
        AND (s.expires_at IS NULL OR s.expires_at > now())
        AND (s.mode <> 'snapshot' OR s.created_by = v.user_id
             OR sn.scope_regions IS NULL OR sn.scope_regions <@ u.allowed_regions)`,
    [dashboardId, [...userIds]]
  );
  for (const r of rows) {
    const level = levelOf(r.mode, r.access ?? "review");
    const frozen = r.mode === "snapshot";
    const held = out.get(r.user_id);
    if (held === undefined) out.set(r.user_id, { level, frozen });
    else
      out.set(r.user_id, {
        level: RANK[level] > RANK[held.level] ? level : held.level,
        frozen: held.frozen && frozen,
      });
  }
  if (userIds.includes(owner)) out.set(owner, { level: "owner", frozen: false });
  return out;
}
