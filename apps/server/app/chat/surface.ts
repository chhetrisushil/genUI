import type { ChatMessage } from "@genui/shared";
import { type A2UIPatch, applyA2UIPatches, createA2UIEmitter } from "@loom/a2ui";
import { appDb, newId } from "../store/db";

// ── A2UI durable chat surface (per dashboard) ────────────────────────────────
// The conversation is an A2UI surface: an ordered log of A2UI patches
// (append → "messages") persisted in Postgres and folded with the protocol's
// own applyA2UIPatches. This makes the chat durable, ordered, and fully
// reconstructable from the log — so it survives reloads and restarts, instead
// of living only in the client's memory. The browser never touches A2UI; it
// reads the folded messages over HTTP.

const SURFACE = "chat";

interface ChatSurfaceState {
  messages?: ChatMessage[];
}

/** Persist one A2UI patch for a dashboard's chat surface. */
async function persistPatch(dashboardId: string, patch: A2UIPatch): Promise<void> {
  await appDb.query(`INSERT INTO app.chat_patches (dashboard_id, patch) VALUES ($1, $2)`, [
    dashboardId,
    JSON.stringify(patch),
  ]);
}

/** Append a message to a dashboard's chat surface (durable). Drives the append
 * through A2UI's emitter so the stored patch is protocol-canonical. */
export async function appendChatMessage(
  dashboardId: string,
  message: Omit<ChatMessage, "id"> & { id?: string }
): Promise<ChatMessage> {
  const full: ChatMessage = { ...message, id: message.id ?? newId("msg") };
  let captured: A2UIPatch[] = [];
  const emitter = createA2UIEmitter((_type, payload) => {
    captured = (payload as { patches: A2UIPatch[] }).patches;
  }, SURFACE);
  emitter.append("messages", full);
  for (const p of captured) await persistPatch(dashboardId, p);
  return full;
}

/** Fold the patch log into the current conversation for a dashboard. */
export async function getChat(dashboardId: string): Promise<ChatMessage[]> {
  const { rows } = await appDb.query(
    `SELECT patch FROM app.chat_patches WHERE dashboard_id = $1 ORDER BY id`,
    [dashboardId]
  );
  const patches = rows.map((r) => r.patch as A2UIPatch);
  const state = applyA2UIPatches({}, patches) as ChatSurfaceState;
  return state.messages ?? [];
}
