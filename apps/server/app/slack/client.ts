import type { SlackBlock } from "./blocks";

// ── The slice of Slack's Web API this bot needs ──────────────────────────────
//
// Four calls, over fetch. `@slack/bolt` would bring a framework and a dependency
// tree to replace roughly this much code, and genUI already hand-rolls its MCP
// transport for the same reason: what a small surface costs in convenience it
// repays in there being nothing between the wire and the code you are debugging.
//
// Slack answers HTTP 200 with `{ ok: false, error }` for application failures,
// so a non-throwing fetch is not a success — every call checks `ok`.

const SLACK_API = "https://slack.com/api";

export class SlackApiError extends Error {
  readonly method: string;
  readonly slackError: string;
  constructor(method: string, slackError: string) {
    super(`slack ${method} failed: ${slackError}`);
    this.name = "SlackApiError";
    this.method = method;
    this.slackError = slackError;
  }
}

async function call<T>(method: string, token: string, body: unknown): Promise<T> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
  });
  const payload = (await res.json()) as { ok: boolean; error?: string } & T;
  if (!payload.ok) throw new SlackApiError(method, payload.error ?? `http ${res.status}`);
  return payload;
}

/** `files.getUploadURLExternal` is form-encoded, unlike the JSON endpoints. */
async function callForm<T>(
  method: string,
  token: string,
  fields: Record<string, string>
): Promise<T> {
  const res = await fetch(`${SLACK_API}/${method}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(fields).toString(),
  });
  const payload = (await res.json()) as { ok: boolean; error?: string } & T;
  if (!payload.ok) throw new SlackApiError(method, payload.error ?? `http ${res.status}`);
  return payload;
}

export interface PostedMessage {
  channel: string;
  ts: string;
}

export interface UploadedFile {
  id: string;
  permalink?: string;
}

export interface SlackClient {
  /** The bot's own user id, so it can ignore its own messages. */
  botUserId(): Promise<string>;
  post(input: {
    channel: string;
    text: string;
    blocks?: SlackBlock[];
    threadTs?: string;
  }): Promise<PostedMessage>;
  update(input: {
    channel: string;
    ts: string;
    text: string;
    blocks?: SlackBlock[];
  }): Promise<void>;
  /** Open a Socket Mode connection; returns the single-use WebSocket URL. */
  openSocket(appToken: string): Promise<string>;
  /** Upload a file and share it into a channel; returns its file id. */
  uploadImage(input: {
    channel: string;
    threadTs?: string;
    filename: string;
    title: string;
    bytes: Buffer;
  }): Promise<UploadedFile>;
}

export function createSlackClient(botToken: string): SlackClient {
  let cachedBotUserId: string | undefined;
  return {
    async botUserId() {
      if (cachedBotUserId === undefined) {
        const auth = await call<{ user_id: string }>("auth.test", botToken, {});
        cachedBotUserId = auth.user_id;
      }
      return cachedBotUserId;
    },
    async post({ channel, text, blocks, threadTs }) {
      const res = await call<PostedMessage>("chat.postMessage", botToken, {
        channel,
        text,
        ...(blocks !== undefined && { blocks }),
        ...(threadTs !== undefined && { thread_ts: threadTs }),
        unfurl_links: false,
      });
      return { channel: res.channel, ts: res.ts };
    },
    async update({ channel, ts, text, blocks }) {
      await call("chat.update", botToken, {
        channel,
        ts,
        text,
        // An update with no blocks must CLEAR them, or a progress message's
        // placeholder outlives the result that replaced its text.
        blocks: blocks ?? [],
      });
    },
    async openSocket(appToken) {
      const res = await call<{ url: string }>("apps.connections.open", appToken, {});
      return res.url;
    },
    // Slack's three-step external upload: reserve a URL, PUT the bytes, then
    // complete — sharing into the channel in the same call so the file is
    // visible to the message that references it. (`files.upload` is retired.)
    async uploadImage({ channel, threadTs, filename, title, bytes }) {
      const reserve = await callForm<{ upload_url: string; file_id: string }>(
        "files.getUploadURLExternal",
        botToken,
        { filename, length: String(bytes.length) }
      );
      const put = await fetch(reserve.upload_url, { method: "POST", body: new Uint8Array(bytes) });
      if (!put.ok) throw new SlackApiError("upload", `PUT ${put.status}`);

      const done = await call<{ files: { id: string; permalink?: string }[] }>(
        "files.completeUploadExternal",
        botToken,
        {
          files: [{ id: reserve.file_id, title }],
          channel_id: channel,
          ...(threadTs !== undefined && { thread_ts: threadTs }),
        }
      );
      const file = done.files[0];
      return {
        id: file?.id ?? reserve.file_id,
        ...(file?.permalink && { permalink: file.permalink }),
      };
    },
  };
}
