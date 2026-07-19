import type { NotificationInfo, NotificationType } from "@genui/shared";
import { appDb, newId } from "./db";

export async function addNotification(input: {
  userId?: string; // omit = broadcast
  type: NotificationType;
  payload: Record<string, unknown>;
}): Promise<NotificationInfo> {
  const id = newId("ntf");
  const { rows } = await appDb.query(
    `INSERT INTO app.notifications (id, user_id, type, payload) VALUES ($1, $2, $3, $4)
     RETURNING created_at`,
    [id, input.userId ?? null, input.type, JSON.stringify(input.payload)]
  );
  return {
    id,
    type: input.type,
    payload: input.payload,
    createdAt: new Date(rows[0].created_at).toISOString(),
    read: false,
  };
}

export async function listNotifications(userId: string): Promise<NotificationInfo[]> {
  const { rows } = await appDb.query(
    `SELECT * FROM app.notifications WHERE user_id IS NULL OR user_id = $1
      ORDER BY created_at DESC LIMIT 50`,
    [userId]
  );
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    payload: r.payload,
    createdAt: new Date(r.created_at).toISOString(),
    read: r.read,
  }));
}

export async function markNotificationsRead(userId: string): Promise<void> {
  await appDb.query(
    `UPDATE app.notifications SET read = true WHERE user_id IS NULL OR user_id = $1`,
    [userId]
  );
}
