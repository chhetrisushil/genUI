import type * as http from "node:http";
import type { AccessLevel, ServerEvent } from "@genui/shared";
import { audienceOf } from "../store/shareVisits";
import { type BusEnvelope, publish } from "./bus";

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

/** Deliver an event to this instance's local SSE connections. */
function deliverLocal(
  mode: "user" | "broadcast" | "except",
  target: string | null,
  event: ServerEvent
): void {
  const line = `data: ${JSON.stringify(event)}\n\n`;
  if (mode === "user") {
    if (target === null) return;
    for (const res of [...(clientsByUser.get(target) ?? [])]) writeTo(target, res, line);
    return;
  }
  // broadcast (to all) or except (all but `target`)
  for (const [uid, set] of clientsByUser) {
    if (mode === "except" && uid === target) continue;
    for (const res of [...set]) writeTo(uid, res, line);
  }
}

/** Push to one user, or broadcast when userId is null. Delivered locally now and
 * (when clustered) published so other replicas deliver to their own clients. */
export function pushEvent(userId: string | null, event: ServerEvent): void {
  const mode = userId === null ? "broadcast" : "user";
  deliverLocal(mode, userId, event);
  void publish({ t: "sse", mode, target: userId, event });
}

/** Broadcast to every connected user EXCEPT one (the originator of an action,
 * who already sees it locally) — for live multi-viewer sync. */
export function pushEventExcept(exceptUserId: string, event: ServerEvent): void {
  deliverLocal("except", exceptUserId, event);
  void publish({ t: "sse", mode: "except", target: exceptUserId, event });
}

/** One dashboard's event, in the two readings its audience may receive. */
export interface DashboardEvent {
  dashboardId: string;
  /** For the owner and editors. */
  editor: ServerEvent;
  /** For a viewer (a review or snapshot share): no editor-only detail. */
  viewer: ServerEvent;
}

/** Deliveries run one after another, so a dashboard's frames arrive in the order they were
 * pushed (a chat's question before its answer) although each resolves its audience first. */
let deliveries: Promise<void> = Promise.resolve();

async function deliverDashboard(e: DashboardEvent): Promise<void> {
  const users = [...clientsByUser.keys()];
  if (users.length === 0) return;
  let audience: Map<string, AccessLevel>;
  try {
    audience = await audienceOf(e.dashboardId, users);
  } catch (err) {
    console.error("[sse] audience lookup failed:", err);
    return;
  }
  const editorLine = `data: ${JSON.stringify(e.editor)}\n\n`;
  const viewerLine = e.viewer === e.editor ? editorLine : `data: ${JSON.stringify(e.viewer)}\n\n`;
  for (const [uid, level] of audience) {
    // Edit rights (services/access `canEdit`, not imported: access → dashboards → sse).
    const line = level === "owner" || level === "edit" ? editorLine : viewerLine;
    for (const res of [...(clientsByUser.get(uid) ?? [])]) writeTo(uid, res, line);
  }
}

function enqueueDashboard(e: DashboardEvent): void {
  deliveries = deliveries.then(() => deliverDashboard(e));
}

/**
 * Push a dashboard's event to ITS audience only — the owner and the users who opened it through
 * a live share link, each at that link's level (editors get `editor`, viewers `viewer`) — never
 * to another user. Delivered locally and (when clustered) on every other replica.
 */
export function pushDashboardEvent(e: DashboardEvent): void {
  enqueueDashboard(e);
  void publish({
    t: "sse-dashboard",
    dashboardId: e.dashboardId,
    editor: e.editor,
    viewer: e.viewer,
  });
}

/** Deliver an SSE event that arrived from another replica over the bus. */
export function applyRemoteSse(
  env: Extract<BusEnvelope, { t: "sse" }> | Extract<BusEnvelope, { t: "sse-dashboard" }>
): void {
  if (env.t === "sse-dashboard") {
    enqueueDashboard({ dashboardId: env.dashboardId, editor: env.editor, viewer: env.viewer });
    return;
  }
  deliverLocal(env.mode, env.target, env.event);
}

function ensureHeartbeat(): void {
  if (heartbeat !== undefined) return;
  heartbeat = setInterval(() => {
    for (const [uid, set] of clientsByUser)
      for (const res of [...set]) writeTo(uid, res, ":ping\n\n");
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
