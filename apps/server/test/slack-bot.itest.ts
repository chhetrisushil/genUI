import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBot } from "../app/slack/bot";
import { SlackApiError } from "../app/slack/client";
import type { PostedMessage, SlackClient, UploadedFile } from "../app/slack/client";
import type { SlackEvent } from "../app/slack/socket";
import { migrateLoomDb, seedDomainDb } from "./db";

// The bot against the REAL genUI: a fake Slack (the only thing that has to be
// faked — it is somebody else's SaaS) driving generation, refinement in a
// thread, and rendering, all through the same services the studio uses.
//
// What this covers that unit tests cannot: that a chat sentence really does
// produce a published dashboard, that the thread binding survives into a second
// turn, and that what lands in the channel is the live data.

const BOT_USER = "U01BOT2XYZ";
const CHANNEL = "C_TEST";

interface Sent {
  channel: string;
  ts: string;
  text: string;
  blocks?: unknown[];
  threadTs?: string;
}

interface Uploaded {
  filename: string;
  bytes: number;
  /** The PNG magic number — proof it really is an image, not a stringified SVG. */
  isPng: boolean;
}

function fakeSlack(): { client: SlackClient; sent: Sent[]; uploads: Uploaded[] } {
  const sent: Sent[] = [];
  const uploads: Uploaded[] = [];
  let n = 0;
  const client: SlackClient = {
    async botUserId() {
      return BOT_USER;
    },
    async post({ channel, text, blocks, threadTs }): Promise<PostedMessage> {
      n += 1;
      const ts = `${n}.0001`;
      sent.push({ channel, ts, text, ...(blocks && { blocks }), ...(threadTs && { threadTs }) });
      return { channel, ts };
    },
    async update({ channel, ts, text, blocks }) {
      const existing = sent.find((m) => m.ts === ts && m.channel === channel);
      if (existing === undefined) throw new Error(`update of unknown message ${ts}`);
      existing.text = text;
      existing.blocks = blocks;
    },
    async openSocket() {
      throw new Error("not used");
    },
    async uploadImage({ filename, bytes }): Promise<UploadedFile> {
      uploads.push({
        filename,
        bytes: bytes.length,
        isPng: bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a",
      });
      return { id: `F${uploads.length}` };
    },
  };
  return { client, sent, uploads };
}

const message = (text: string, threadTs?: string): SlackEvent => ({
  type: "app_mention",
  text,
  user: "U_HUMAN",
  channel: CHANNEL,
  ts: `${Date.now()}.0001`,
  ...(threadTs !== undefined && { thread_ts: threadTs }),
});

const bodyOf = (m: Sent): string => JSON.stringify(m.blocks ?? m.text);

let close: (() => Promise<void>) | undefined;
let mcp: { close: () => Promise<void> } | undefined;

beforeAll(async () => {
  // The bot talks to the services directly, so the app tables and the domain
  // seed have to be real; there is no HTTP server in this test.
  const [loom, domain] = await Promise.all([migrateLoomDb(), seedDomainDb()]);
  await Promise.all([loom.end(), domain.end()]);
  process.env.GENUI_LLM_OFFLINE = "1";

  // Generation fetches its data over MCP, so the domain tool server has to be
  // listening — the sibling suites get one from `startTestServer`, and this file
  // has none because it drives the services in-process instead of over HTTP.
  // Without it every generation fails with a bare `TypeError: fetch failed` and
  // the bot answers with its apology text, which is what the assertions then see.
  //
  // Bound to `MCP_PORT` rather than a port of our own: `wiring` resolves that at
  // import time (this file's imports reach it through slack/bot), so it is already
  // fixed by the time this hook runs, and it is the port `mcpClient` will call.
  //
  // If something is ALREADY serving that port, borrow it instead of failing. The
  // something is almost always `pnpm dev:server`, and a developer running the app
  // while running its tests is doing a normal thing — the alternative is an
  // EADDRINUSE that looks like a broken test suite. A borrowed server is not ours
  // to close, hence the `owned` flag.
  const { startDomainMcpServer } = await import("../app/domain/mcpServer");
  const { domainDb } = await import("../app/store/db");
  const { cachedAllowedRegions } = await import("../app/store/users");
  const { composeRegionResolver } = await import("../app/store/viewerScope");
  const { MCP_PORT, mcpClient } = await import("../app/wiring");
  try {
    mcp = await startDomainMcpServer(
      domainDb,
      composeRegionResolver(cachedAllowedRegions),
      MCP_PORT
    );
  } catch (err) {
    if ((err as { code?: string }).code !== "EADDRINUSE") throw err;
    console.log(`[slack-bot.itest] reusing the domain MCP server already on :${MCP_PORT}`);
  }
  await mcpClient.connect();

  // Content-addressed blobs (sealed Experiences, reshape scripts) live in Postgres behind a
  // memory tier; main.ts attaches it at boot, and this file boots no server, so it does it here —
  // `app.experience_versions` references `app.content_blobs`, so a memory-only blob cannot be versioned.
  const { PgContentStore } = await import("../app/store/content");
  const { appDb } = await import("../app/store/db");
  const { experienceBlobs } = await import("../app/store/experiences");
  const { scripts } = await import("../app/wiring");
  scripts.attach(new PgContentStore(appDb));
  experienceBlobs.attach(new PgContentStore(appDb));

  const { bindApp } = await import("../app/services/dashboards");
  const { app } = await import("../app/config");
  bindApp(app);
  const { closePools } = await import("../app/store/db");
  close = closePools;
}, 90_000);

afterAll(async () => {
  await mcp?.close();
  await close?.();
});

describe("a sentence becomes a dashboard", () => {
  it("builds, publishes and lets SLACK draw the charts", async () => {
    const { client, sent, uploads } = fakeSlack();
    const bot = createBot({ client, principal: "alice", publicOrigin: "https://genui.test" });

    const event = message("<@U01BOT2XYZ> sales overview");
    await bot.handle(event, BOT_USER);

    // One message: a placeholder, edited into the answer — not a second post,
    // which would leave "Building…" stranded above the result.
    expect(sent).toHaveLength(1);
    const answer = sent[0];
    expect(answer.threadTs).toBe(event.ts);
    expect(answer.blocks?.[0]).toMatchObject({ type: "header" });

    const kinds = (answer.blocks as { type: string }[]).map((b) => b.type);
    // Slack's own chart blocks, within its two-per-message limit.
    const charts = kinds.filter((t) => t === "data_visualization");
    expect(charts.length).toBeGreaterThan(0);
    expect(charts.length).toBeLessThanOrEqual(2);
    // …and its own table block for tabular data.
    expect(kinds).toContain("table");

    // An image only appears for what native could not take, and then it is real.
    if (kinds.includes("image")) {
      expect(uploads).toHaveLength(1);
      expect(uploads[0].isPng).toBe(true);
    }
    expect(bodyOf(answer)).toContain("Built in");
    expect(bodyOf(answer)).toContain("https://genui.test/p/pub_");
  }, 120_000);

  it("falls back to the image when Slack refuses the native blocks", async () => {
    const { client, sent, uploads } = fakeSlack();
    // What a workspace without the new block types answers. The dashboard must
    // still arrive; only its rendering may degrade.
    let refusals = 0;
    const picky: SlackClient = {
      ...client,
      async update(input) {
        const kinds = (input.blocks ?? []).map((b) => b.type);
        if (kinds.includes("data_visualization") || kinds.includes("table")) {
          refusals += 1;
          throw new SlackApiError("chat.update", "invalid_blocks");
        }
        return client.update(input);
      },
    };
    const bot = createBot({ client: picky, principal: "alice" });

    await bot.handle(message("<@U01BOT2XYZ> sales overview"), BOT_USER);
    expect(refusals).toBe(1);
    const kinds = (sent[0].blocks as { type: string }[]).map((b) => b.type);
    expect(kinds).toContain("image");
    expect(uploads.at(-1)?.isPng).toBe(true);
  }, 120_000);

  it("falls back to text when neither native nor image can be posted", async () => {
    const { client, sent } = fakeSlack();
    const broken: SlackClient = {
      ...client,
      async uploadImage() {
        throw new Error("slack files are down");
      },
      async update(input) {
        const kinds = (input.blocks ?? []).map((b) => b.type);
        if (kinds.includes("data_visualization") || kinds.includes("table")) {
          throw new SlackApiError("chat.update", "invalid_blocks");
        }
        return client.update(input);
      },
    };
    const bot = createBot({ client: broken, principal: "alice" });

    await bot.handle(message("<@U01BOT2XYZ> sales overview"), BOT_USER);
    expect(sent).toHaveLength(1);
    const body = bodyOf(sent[0]);
    expect(body).not.toContain('"type":"image"');
    // The text rendering, in full: unicode charts, not an apology.
    expect(body).toMatch(/[█▁▂▃▄▅▆▇]|\*\d/);
  }, 120_000);

  it("routes a threaded reply to the bound dashboard, not to a new one", async () => {
    const { client, sent } = fakeSlack();
    const bot = createBot({ client, principal: "alice" });

    const first = message("<@U01BOT2XYZ> sales overview");
    await bot.handle(first, BOT_USER);
    const built = JSON.parse(bodyOf(sent[0]))[0].text.text as string;

    // A bare sentence in the thread is a change to THAT dashboard. What proves
    // it took the refine path is the WORDING the bot chose — "Updated", never
    // "Built" — plus the answer landing in the same thread on the same board.
    await bot.handle(message("add a table of top products", first.ts), BOT_USER);
    expect(sent).toHaveLength(2);
    const after = sent[1];
    expect(after.threadTs).toBe(first.ts);
    expect(bodyOf(after)).toContain("Updated in");
    expect(bodyOf(after)).not.toContain("Built in");
    // Same dashboard, so the same title — a new generation would have renamed it.
    expect(JSON.parse(bodyOf(after))[0].text.text).toBe(built);
  }, 180_000);

  it("lists and opens without spending a generation", async () => {
    const { client, sent } = fakeSlack();
    const bot = createBot({ client, principal: "alice" });

    await bot.handle(message("<@U01BOT2XYZ> list"), BOT_USER);
    const listed = bodyOf(sent[0]);
    expect(listed).toMatch(/Published dashboards/);

    // Open one of the names the bot itself just offered, rather than a title
    // this test assumes exists.
    // The list escapes for Slack mrkdwn; a human types what they SEE, so decode
    // the entities the way reading the rendered message does.
    const name = /\*([^*]+)\* {2}`pub_/
      .exec(listed)?.[1]
      ?.replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">");
    expect(name, "list should offer at least one studio dashboard").toBeDefined();

    await bot.handle(message(`<@U01BOT2XYZ> open ${name}`, undefined), BOT_USER);
    const opened = sent[1];
    // No generation: the answer is the dashboard, and it came back in seconds.
    expect(opened.text).not.toContain("Building");
    expect(JSON.parse(bodyOf(opened))[0]).toMatchObject({ type: "header" });
    expect(opened.text).toContain(name as string);
  }, 120_000);

  it("ignores its own messages and every other bot", async () => {
    const { client, sent } = fakeSlack();
    const bot = createBot({ client, principal: "alice" });
    await bot.handle({ ...message("<@U01BOT2XYZ> hi"), user: BOT_USER }, BOT_USER);
    await bot.handle({ ...message("<@U01BOT2XYZ> hi"), bot_id: "B_OTHER" }, BOT_USER);
    expect(sent).toHaveLength(0);
  });

  it("answers a failure in the thread instead of going silent", async () => {
    const { client, sent } = fakeSlack();
    const bot = createBot({ client, principal: "nobody-at-all" });
    await bot.handle(message("<@U01BOT2XYZ> open nothing that exists"), BOT_USER);
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toMatch(/couldn't find|warning/i);
  }, 60_000);
});
