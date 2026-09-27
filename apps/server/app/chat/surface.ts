import { pushDashboardEvent } from "../http/sse";
import { type StoredChatMessage, chatVariants } from "../services/viewerText";
import { appDb, newId } from "../store/db";
import { type A2UIPatch, capturePatches, foldSurface } from "../surface/a2ui";

// ── A2UI durable chat surface (per dashboard) ────────────────────────────────
// The conversation is an A2UI surface: an ordered log of A2UI patches
// (append → "messages") persisted in Postgres and folded with the protocol's
// applyA2UIPatches (via the shared surface helpers). Durable, ordered, and
// reconstructable from the log — so it survives reloads and restarts instead of
// living only in the client's memory. The browser never touches A2UI; it reads
// the folded messages over HTTP.

const SURFACE = "chat";

interface ChatSurfaceState {
  messages?: StoredChatMessage[];
}

/** Append a message to a dashboard's chat surface (durable) and push it live over
 * SSE to EVERY connected viewer OF THIS DASHBOARD (its owner and share recipients, each at
 * its own access: `editorText`, the editor-only detail, reaches the owner and editors only;
 * a viewer reads `text`) — including the acting user's own other tabs, so
 * the conversation stays in sync across all active surfaces. Clients filter by
 * dashboardId and dedupe by message id (a reconnect/refetch can't double-post),
 * so the chat is server-authoritative: surfaces render it purely from this feed
 * rather than from local optimism. `broadcast: false` opts out (durable only). */
export async function appendChatMessage(
  dashboardId: string,
  message: Omit<StoredChatMessage, "id"> & { id?: string },
  opts: { broadcast?: boolean } = {}
): Promise<StoredChatMessage> {
  const full: StoredChatMessage = { ...message, id: message.id ?? newId("msg") };
  const patches = capturePatches(SURFACE, (ui) => ui.append("messages", full));
  for (const p of patches) {
    await appDb.query("INSERT INTO app.chat_patches (dashboard_id, patch) VALUES ($1, $2)", [
      dashboardId,
      JSON.stringify(p),
    ]);
  }
  if (opts.broadcast !== false) {
    // To the dashboard's whole audience: the acting user's sibling tabs get it too —
    // per-user SSE can't exclude just the originating connection, and the client
    // dedupes by id anyway.
    const { editor, viewer } = chatVariants(full);
    pushDashboardEvent({
      dashboardId,
      editor: { kind: "chat_message", dashboardId, message: editor },
      viewer: { kind: "chat_message", dashboardId, message: viewer },
    });
  }
  return full;
}

/** Most recent messages returned to a client opening a dashboard. Each patch is
 * one appended message, so bounding the patch scan bounds both the fold work and
 * the payload — a long-lived conversation can't degrade every open to O(n). */
const MAX_CHAT_MESSAGES = 200;

/** Fold the patch log into the current conversation for a dashboard (most recent
 * MAX_CHAT_MESSAGES, oldest-first) — STORED messages: serve them through `chatFor`. */
export async function getChat(dashboardId: string): Promise<StoredChatMessage[]> {
  const { rows } = await appDb.query(
    `SELECT patch FROM (
       SELECT id, patch FROM app.chat_patches WHERE dashboard_id = $1 ORDER BY id DESC LIMIT $2
     ) recent ORDER BY id ASC`,
    [dashboardId, MAX_CHAT_MESSAGES]
  );
  const state = foldSurface(rows.map((r) => r.patch as A2UIPatch)) as ChatSurfaceState;
  return state.messages ?? [];
}
