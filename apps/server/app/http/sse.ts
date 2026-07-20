import type * as http from "node:http";
import type { ServerEvent } from "@genui/shared";

// Per-user SSE fan-out. Flows and the tool watcher push ServerEvents here;
// the /api/events route registers connections.

const clientsByUser = new Map<string, Set<http.ServerResponse>>();

export function addClient(userId: string, res: http.ServerResponse): void {
  let set = clientsByUser.get(userId);
  if (!set) {
    set = new Set();
    clientsByUser.set(userId, set);
  }
  set.add(res);
}

export function removeClient(userId: string, res: http.ServerResponse): void {
  clientsByUser.get(userId)?.delete(res);
}

/** Push to one user, or broadcast when userId is null. */
export function pushEvent(userId: string | null, event: ServerEvent): void {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  const targets =
    userId === null
      ? [...clientsByUser.values()].flatMap((s) => [...s])
      : [...(clientsByUser.get(userId) ?? [])];
  for (const res of targets) res.write(line);
}

/** Broadcast to every connected user EXCEPT one (the originator of an action,
 * who already sees it locally) — for live multi-viewer sync. */
export function pushEventExcept(exceptUserId: string, event: ServerEvent): void {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const [userId, set] of clientsByUser) {
    if (userId === exceptUserId) continue;
    for (const res of set) res.write(line);
  }
}
