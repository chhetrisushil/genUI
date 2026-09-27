import type { ServerEvent } from "@genui/shared";
import { Client } from "pg";
import { appDb } from "../store/db";
import { INSTANCE_ID } from "../store/instance";

// ── Cross-instance event bus (Postgres LISTEN/NOTIFY) ────────────────────────
// Opt-in clustering (GENUI_CLUSTER=1). The in-memory SSE fan-out, generation
// progress, and token revocation are per-process; to run 2+ replicas those
// signals must reach whichever replica holds a given user's SSE stream. Every
// push is delivered LOCALLY immediately (so single-instance is unaffected and
// large payloads still work locally) and, when clustered, also published here so
// the other replicas deliver to their own local connections.
//
// Each message carries the originating instance id; a replica ignores its own
// messages (it already delivered locally) to avoid double-delivery. The id is
// the same one the timer leases record as their owner (store/instance.ts).

const CHANNEL = "genui_bus";
/** pg_notify payloads are capped at 8000 bytes; stay under with headroom. */
const MAX_PAYLOAD = 7000;

/** The message content (no routing metadata). */
export type BusPayload =
  | { t: "sse"; mode: "user" | "broadcast" | "except"; target: string | null; event: ServerEvent }
  /** A dashboard's event: each replica delivers it to that dashboard's audience, per level. */
  | { t: "sse-dashboard"; dashboardId: string; editor: ServerEvent; viewer?: ServerEvent }
  | { t: "revoke"; jti: string; exp: number };

/** A payload tagged with its originating instance (added at publish time). */
export type BusEnvelope = BusPayload & { origin: string };

let listener: Client | undefined;
let enabled = false;
let busUrl = "";
let onRemote: (env: BusEnvelope) => void = () => {};
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

export function busEnabled(): boolean {
  return enabled;
}

async function openListener(): Promise<void> {
  const c = new Client({ connectionString: busUrl });
  c.on("error", (err) => {
    console.error("[bus] listener error:", err.message);
    scheduleReconnect();
  });
  c.on("notification", (n) => {
    if (!n.payload) return;
    try {
      const env = JSON.parse(n.payload) as BusEnvelope;
      if (env.origin === INSTANCE_ID) return; // already delivered locally
      onRemote(env);
    } catch (err) {
      console.error("[bus] bad payload:", err);
    }
  });
  await c.connect();
  await c.query(`LISTEN ${CHANNEL}`);
  listener = c;
}

function scheduleReconnect(): void {
  if (!enabled || reconnectTimer !== undefined) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    void (async () => {
      await listener?.end().catch(() => {});
      listener = undefined;
      try {
        await openListener();
        console.log("[bus] reconnected");
      } catch {
        scheduleReconnect();
      }
    })();
  }, 1500);
  reconnectTimer.unref?.();
}

export async function startBus(url: string, handler: (env: BusEnvelope) => void): Promise<void> {
  enabled = true;
  busUrl = url;
  onRemote = handler;
  await openListener();
  console.log(`[bus] clustered mode on (instance ${INSTANCE_ID.slice(0, 8)})`);
}

/** Publish an event to the other replicas. No-op (and free) when not clustered. */
export async function publish(env: BusPayload): Promise<void> {
  if (!enabled) return;
  const payload = JSON.stringify({ ...env, origin: INSTANCE_ID } satisfies BusEnvelope);
  if (payload.length > MAX_PAYLOAD) {
    console.warn(
      `[bus] event too large for cross-instance delivery (${payload.length}b) — local only`
    );
    return;
  }
  try {
    await appDb.query("SELECT pg_notify($1, $2)", [CHANNEL, payload]);
  } catch (err) {
    console.error("[bus] publish failed:", err);
  }
}

export async function stopBus(): Promise<void> {
  enabled = false;
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  await listener?.end().catch(() => {});
  listener = undefined;
}
