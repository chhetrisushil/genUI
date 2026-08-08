import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBot } from "../app/slack/bot";
import type { PostedMessage, SlackClient } from "../app/slack/client";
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

function fakeSlack(): { client: SlackClient; sent: Sent[] } {
  const sent: Sent[] = [];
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
  };
  return { client, sent };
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

beforeAll(async () => {
  // The bot talks to the services directly, so the app tables and the domain
  // seed have to be real; there is no HTTP server in this test.
  const [loom, domain] = await Promise.all([migrateLoomDb(), seedDomainDb()]);
  await Promise.all([loom.end(), domain.end()]);
  process.env.GENUI_LLM_OFFLINE = "1";
  const { bindApp } = await import("../app/services/dashboards");
  const { app } = await import("../app/config");
  bindApp(app);
  const { closePools } = await import("../app/store/db");
  close = closePools;
}, 90_000);

afterAll(async () => {
  await close?.();
});

describe("a sentence becomes a dashboard", () => {
  it("builds, publishes and renders it into the thread", async () => {
    const { client, sent } = fakeSlack();
    const bot = createBot({ client, principal: "alice", publicOrigin: "https://genui.test" });

    const event = message("<@U01BOT2XYZ> sales overview");
    await bot.handle(event, BOT_USER);

    // One message: a placeholder, edited into the answer — not a second post,
    // which would leave "Building…" stranded above the result.
    expect(sent).toHaveLength(1);
    const answer = sent[0];
    expect(answer.threadTs).toBe(event.ts);
    expect(answer.blocks?.[0]).toMatchObject({ type: "header" });

    const body = bodyOf(answer);
    expect(body).toContain("Built in");
    expect(body).toContain("https://genui.test/p/pub_"); // the live page, published
    // Real data, rendered in Slack's vocabulary rather than described.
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
    const name = /\*([^*]+)\* {2}`pub_/.exec(listed)?.[1];
    expect(name, "list should offer at least one studio dashboard").toBeDefined();

    await bot.handle(message(`<@U01BOT2XYZ> open ${name}`, undefined), BOT_USER);
    const opened = sent[1];
    // No generation: the answer is the dashboard, and it came back in seconds.
    expect(opened.text).not.toContain("Building");
    expect(JSON.parse(bodyOf(opened))[0]).toMatchObject({ type: "header" });
    expect(bodyOf(opened)).toContain(name as string);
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
