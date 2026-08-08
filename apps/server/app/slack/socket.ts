import type { SlackClient } from "./client";

// ── Socket Mode ──────────────────────────────────────────────────────────────
//
// Slack pushes events over a WebSocket it hands out per connection, rather than
// POSTing to a public URL. That is the right transport here: genUI runs on a
// laptop or inside a VPC as often as on the open internet, and Socket Mode needs
// no ingress, no tunnel, and no request-signature verification — the connection
// itself is the authentication.
//
// Node ships a WebSocket client (stable since 22), so this costs no dependency.
//
// Two behaviours Slack requires and will otherwise punish:
//   • ACK every envelope within 3s, or Slack redelivers it — which for a
//     generation request means building the same dashboard twice. So the ack is
//     sent BEFORE the handler runs, never after.
//   • Honour `disconnect` (Slack recycles connections every ~hour, and warns
//     first with `refresh_requested`) by opening a fresh URL, not by retrying
//     the dead one.

export interface SocketEnvelope {
  envelope_id?: string;
  type: string;
  payload?: { event?: SlackEvent; [key: string]: unknown };
  /** Slack sets this when a handler must respond in the ack itself. */
  accepts_response_payload?: boolean;
}

export interface SlackEvent {
  type: string;
  subtype?: string;
  text?: string;
  user?: string;
  bot_id?: string;
  channel?: string;
  channel_type?: string;
  ts?: string;
  thread_ts?: string;
}

export interface SocketModeOptions {
  client: SlackClient;
  appToken: string;
  onEvent: (event: SlackEvent) => Promise<void>;
  /** Backoff ceiling between reconnect attempts. */
  maxBackoffMs?: number;
  log?: (message: string) => void;
}

export interface SocketModeConnection {
  stop(): Promise<void>;
}

/** Decide what to do with one envelope. Pure, so the protocol rules are testable. */
export function planEnvelope(envelope: SocketEnvelope): {
  ack: boolean;
  reconnect: boolean;
  event?: SlackEvent;
} {
  switch (envelope.type) {
    case "hello":
      return { ack: false, reconnect: false };
    case "disconnect":
      // Includes `refresh_requested` — a scheduled recycle, not a failure.
      return { ack: false, reconnect: true };
    case "events_api": {
      const event = envelope.payload?.event;
      return { ack: envelope.envelope_id !== undefined, reconnect: false, ...(event && { event }) };
    }
    default:
      // Slash commands and interactivity arrive here too; ack so Slack stops
      // resending, and ignore the body until the bot handles those shapes.
      return { ack: envelope.envelope_id !== undefined, reconnect: false };
  }
}

export async function connectSocketMode(options: SocketModeOptions): Promise<SocketModeConnection> {
  const { client, appToken, onEvent } = options;
  const log = options.log ?? (() => {});
  const maxBackoffMs = options.maxBackoffMs ?? 30_000;

  let socket: WebSocket | undefined;
  let stopped = false;
  let attempt = 0;

  const open = async (): Promise<void> => {
    if (stopped) return;
    try {
      const url = await client.openSocket(appToken);
      const ws = new WebSocket(url);
      socket = ws;

      ws.addEventListener("open", () => {
        attempt = 0;
        log("connected");
      });

      ws.addEventListener("message", (message: MessageEvent) => {
        let envelope: SocketEnvelope;
        try {
          envelope = JSON.parse(String(message.data)) as SocketEnvelope;
        } catch {
          return;
        }
        const plan = planEnvelope(envelope);
        // Ack FIRST: Slack redelivers anything unacknowledged within 3s, and a
        // redelivered generation is a second dashboard nobody asked for.
        if (plan.ack && envelope.envelope_id !== undefined) {
          ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        }
        if (plan.reconnect) {
          log("server asked us to reconnect");
          ws.close();
          return;
        }
        if (plan.event !== undefined) {
          void onEvent(plan.event).catch((err) => log(`handler failed: ${String(err)}`));
        }
      });

      ws.addEventListener("close", () => {
        if (stopped) return;
        void reopen();
      });
      ws.addEventListener("error", () => {
        // `close` always follows; reconnect is handled there exactly once.
      });
    } catch (err) {
      log(`connect failed: ${String(err)}`);
      void reopen();
    }
  };

  const reopen = async (): Promise<void> => {
    if (stopped) return;
    attempt += 1;
    const delay = Math.min(maxBackoffMs, 1000 * 2 ** Math.min(attempt, 5));
    log(`reconnecting in ${delay}ms`);
    await new Promise((resolve) => setTimeout(resolve, delay).unref?.());
    await open();
  };

  await open();

  return {
    async stop() {
      stopped = true;
      socket?.close();
    },
  };
}
