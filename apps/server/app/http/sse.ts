import type * as http from "node:http";
import type { ServerEvent } from "@genui/shared";

// Per-user SSE fan-out. Flows and the tool watcher push ServerEvents here;
// the /api/events route registers connections.
//
// Robustness: writes are guarded (a dead/slow client can never crash the
// process or abort the fan-out mid-loop), dead connections are pruned on write
// failure and on excessive backpressure, and a heartbeat both keeps
// intermediaries from dropping idle streams and surfaces half-open sockets that
// never fired 'close'.

const clientsByUser = new Map<string, Set<http.ServerResponse>>();

/** Heartbeat interval — a comment line SSE clients ignore, but writing it
 * detects sockets that silently died (laptop sleep, LB idle-cutoff, NAT). */
const HEARTBEAT_MS = 20_000;
/** Drop a client whose kernel/Node send buffer grows past this (slow consumer). */
const MAX_BUFFER_BYTES = 1_000_000;

let heartbeat: ReturnType<typeof setInterval> | undefined;

export function addClient(userId: string, res: http.ServerResponse): void {
  let set = clientsByUser.get(userId);
  if (!set) {
    set = new Set();
    clientsByUser.set(userId, set);
  }
  set.add(res);
  ensureHeartbeat();
}

export function removeClient(userId: string, res: http.ServerResponse): void {
  const set = clientsByUser.get(userId);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) clientsByUser.delete(userId); // don't leak empty sets
}

/** Write one frame to a connection, pruning it on any failure. Never throws. */
function writeTo(userId: string, res: http.ServerResponse, line: string): void {
  try {
    if (res.writableEnded || res.destroyed) {
      removeClient(userId, res);
      return;
    }
    res.write(line);
    if (res.writableLength > MAX_BUFFER_BYTES) {
      // Consumer can't keep up — drop it rather than buffer unbounded in memory.
      removeClient(userId, res);
      res.destroy();
    }
  } catch {
    removeClient(userId, res);
    try {
      res.destroy();
    } catch {
      /* already torn down */
    }
  }
}

/** Push to one user, or broadcast when userId is null. */
export function pushEvent(userId: string | null, event: ServerEvent): void {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  if (userId === null) {
    for (const [uid, set] of clientsByUser) for (const res of [...set]) writeTo(uid, res, line);
    return;
  }
  for (const res of [...(clientsByUser.get(userId) ?? [])]) writeTo(userId, res, line);
}

/** Broadcast to every connected user EXCEPT one (the originator of an action,
 * who already sees it locally) — for live multi-viewer sync. */
export function pushEventExcept(exceptUserId: string, event: ServerEvent): void {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  for (const [uid, set] of clientsByUser) {
    if (uid === exceptUserId) continue;
    for (const res of [...set]) writeTo(uid, res, line);
  }
}

function ensureHeartbeat(): void {
  if (heartbeat !== undefined) return;
  heartbeat = setInterval(() => {
    for (const [uid, set] of clientsByUser) for (const res of [...set]) writeTo(uid, res, ":ping\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref?.(); // don't keep the process alive for the heartbeat alone
}

/** Drain and close every SSE connection (graceful shutdown). */
export function closeAllClients(): void {
  if (heartbeat !== undefined) {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }
  for (const set of clientsByUser.values()) {
    for (const res of [...set]) {
      try {
        res.end();
      } catch {
        /* already closed */
      }
    }
  }
  clientsByUser.clear();
}
