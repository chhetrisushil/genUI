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

interface NotifSurfaceState {
  items?: NotificationInfo[];
  /** ISO timestamp: notifications at/older than this are read for this user. */
  readAt?: string;
}

async function persist(target: string, patches: A2UIPatch[]): Promise<void> {
  for (const p of patches) {
    await appDb.query(`INSERT INTO app.notification_patches (target, patch) VALUES ($1, $2)`, [
      target,
      JSON.stringify(p),
    ]);
  }
}

async function fold(target: string): Promise<NotifSurfaceState> {
  const { rows } = await appDb.query(
    `SELECT patch FROM app.notification_patches WHERE target = $1 ORDER BY id`,
    [target]
  );
  return foldSurface(rows.map((r) => r.patch as A2UIPatch)) as NotifSurfaceState;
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
  const [mine, broadcast] = await Promise.all([fold(userId), fold(BROADCAST)]);
  const readAt = mine.readAt;
  return [...(mine.items ?? []), ...(broadcast.items ?? [])]
    .map((n) => ({ ...n, read: readAt !== undefined && n.createdAt <= readAt }))
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    .slice(0, 50);
}

export async function markNotificationsRead(userId: string): Promise<void> {
  await persist(
    userId,
    capturePatches(SURFACE, (ui) => ui.set("readAt", new Date().toISOString()))
  );
}
