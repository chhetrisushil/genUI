import type * as http from "node:http";
import type { ServerEvent } from "@genui/shared";
import { type Seat, audienceOf } from "../store/shareVisits";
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

/** How long a dashboard's audience lookup may take before its frame is dropped (logged): a
 * hung query must not hold that dashboard's later frames back forever. */
export const AUDIENCE_TIMEOUT_MS = 5_000;

/** One delivery chain PER DASHBOARD: a dashboard's frames arrive in the order they were pushed
 * (a chat's question before its answer) although each resolves its audience first, and one
 * dashboard's slow lookup never delays another's. A chain is dropped once it drains. */
const chains = new Map<string, Promise<void>>();

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/** The ONLY frame kinds a snapshot seat (a frozen view) receives: user-authored review comments.
 * An allowlist, so a new live frame kind (agent surface, chat, checkpoint, ...) is withheld from
 * snapshot recipients by default. */
const FROZEN_FRAMES: ReadonlySet<ServerEvent["kind"]> = new Set(["comment_added"]);

async function deliverDashboard(e: DashboardEvent): Promise<void> {
  const users = [...clientsByUser.keys()];
  if (users.length === 0) return;
  let audience: Map<string, Seat>;
  try {
    audience = await withTimeout(audienceOf(e.dashboardId, users), AUDIENCE_TIMEOUT_MS);
  } catch (err) {
    console.error(`[sse] audience lookup for ${e.dashboardId} failed; frame dropped:`, err);
    return;
  }
  const editorLine = `data: ${JSON.stringify(e.editor)}\n\n`;
  const viewerLine = e.viewer === e.editor ? editorLine : `data: ${JSON.stringify(e.viewer)}\n\n`;
  const frozenLine = FROZEN_FRAMES.has(e.viewer.kind) ? viewerLine : undefined;
  for (const [uid, { level, frozen }] of audience) {
    // A snapshot seat is a frozen view: it receives only the allowlisted frame kinds.
    if (frozen) {
      if (frozenLine === undefined) continue;
      for (const res of [...(clientsByUser.get(uid) ?? [])]) writeTo(uid, res, frozenLine);
      continue;
    }
    // Edit rights (services/access `canEdit`, not imported: access → dashboards → sse).
    const line = level === "owner" || level === "edit" ? editorLine : viewerLine;
    for (const res of [...(clientsByUser.get(uid) ?? [])]) writeTo(uid, res, line);
  }
}

function enqueueDashboard(e: DashboardEvent): void {
  // Never rejects: a throw in a delivery is logged, and the dashboard's next frame still flows
  // (a rejected link would skip every later `then` and surface as an unhandled rejection).
  const next = (chains.get(e.dashboardId) ?? Promise.resolve())
    .then(() => deliverDashboard(e))
    .catch((err: unknown) => {
      console.error(`[sse] delivery for ${e.dashboardId} failed; frame dropped:`, err);
    });
  chains.set(e.dashboardId, next);
  void next.finally(() => {
    if (chains.get(e.dashboardId) === next) chains.delete(e.dashboardId);
  });
}

/**
 * Push a dashboard's event to ITS audience only — the owner and the users who opened it through
 * a live share link, each at that link's level (editors get `editor`, viewers `viewer`) — never
 * to another user. Delivered locally and (when clustered) on every other replica.
 */
export function pushDashboardEvent(e: DashboardEvent): void {
  enqueueDashboard(e);
  // The viewer reading only when it differs: most frames are the same for both, and a bus
  // payload is capped (pg_notify).
  void publish({
    t: "sse-dashboard",
    dashboardId: e.dashboardId,
    editor: e.editor,
    ...(e.viewer !== e.editor && { viewer: e.viewer }),
  });
}

/** Deliver an SSE event that arrived from another replica over the bus. */
export function applyRemoteSse(
  env: Extract<BusEnvelope, { t: "sse" }> | Extract<BusEnvelope, { t: "sse-dashboard" }>
): void {
  if (env.t === "sse-dashboard") {
    enqueueDashboard({
      dashboardId: env.dashboardId,
      editor: env.editor,
      viewer: env.viewer ?? env.editor,
    });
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
