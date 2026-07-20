import type { NotificationInfo, NotificationType } from "@genui/shared";
import { appDb, newId } from "./db";
import { type A2UIPatch, capturePatches, foldSurface } from "../surface/a2ui";

// ── Notifications feed as an A2UI durable surface ────────────────────────────
// Each user has a "notifications" surface (an ordered A2UI patch log): new
// notifications are `append` patches to `items`, and read-state is a `readAt`
// pointer set per user. Broadcasts land on a shared '__broadcast' surface that
// every user folds together with their own — so a broadcast is one append, yet
// each user's read-state is independent.

const SURFACE = "notifications";
const BROADCAST = "__broadcast";
/** Feed depth returned to the bell; also bounds the per-target patch scan. */
const FEED_LIMIT = 50;

interface NotifSurfaceState {
  items?: NotificationInfo[];
}

async function persist(target: string, patches: A2UIPatch[]): Promise<void> {
  for (const p of patches) {
    await appDb.query(`INSERT INTO app.notification_patches (target, patch) VALUES ($1, $2)`, [
      target,
      JSON.stringify(p),
    ]);
  }
}

/** Fold the most recent `limit` item-appends for a target (oldest-first). Each
 * notification is one append, so bounding the scan bounds the fold — a target's
 * read cost no longer grows with its lifetime history. */
async function foldItems(target: string, limit: number): Promise<NotificationInfo[]> {
  const { rows } = await appDb.query(
    `SELECT patch FROM (
       SELECT id, patch FROM app.notification_patches WHERE target = $1 ORDER BY id DESC LIMIT $2
     ) recent ORDER BY id ASC`,
    [target, limit]
  );
  const state = foldSurface(rows.map((r) => r.patch as A2UIPatch)) as NotifSurfaceState;
  return state.items ?? [];
}

export async function addNotification(input: {
  userId?: string; // omit = broadcast to everyone
  type: NotificationType;
  payload: Record<string, unknown>;
}): Promise<NotificationInfo> {
  const notification: NotificationInfo = {
    id: newId("ntf"),
    type: input.type,
    payload: input.payload,
    createdAt: new Date().toISOString(),
    read: false,
  };
  const target = input.userId ?? BROADCAST;
  await persist(
    target,
    capturePatches(SURFACE, (ui) => ui.append("items", notification))
  );
  return notification;
}

export async function listNotifications(userId: string): Promise<NotificationInfo[]> {
  // The newest FEED_LIMIT overall are a subset of the newest FEED_LIMIT of each
  // target, so scanning FEED_LIMIT per target is sufficient and bounded.
  const [mine, broadcast, readAt] = await Promise.all([
    foldItems(userId, FEED_LIMIT),
    foldItems(BROADCAST, FEED_LIMIT),
    getReadAt(userId),
  ]);
  return [...mine, ...broadcast]
    .map((n) => ({ ...n, read: readAt !== undefined && n.createdAt <= readAt }))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .slice(0, FEED_LIMIT);
}

/** Read-state is a single mutable row per user (upsert), not an append per
 * bell-open — otherwise the per-user patch log grew purely from reads. */
async function getReadAt(userId: string): Promise<string | undefined> {
  const { rows } = await appDb.query(
    `SELECT read_at FROM app.notification_reads WHERE user_id = $1`,
    [userId]
  );
  const at = rows[0]?.read_at;
  return at != null ? new Date(at).toISOString() : undefined;
}

export async function markNotificationsRead(userId: string): Promise<void> {
  await appDb.query(
    `INSERT INTO app.notification_reads (user_id, read_at) VALUES ($1, now())
     ON CONFLICT (user_id) DO UPDATE SET read_at = now()`,
    [userId]
  );
}
