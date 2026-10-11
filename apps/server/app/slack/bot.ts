import { UserFacingError } from "../errors";
import type { DashboardWidget } from "../mcp/payload";
import { listPublishedDashboards, resolveDashboardPayload } from "../mcp/resolve";
import { generateDashboard, publishDashboard, refineDashboard } from "../services/dashboards";
import { newId } from "../store/db";
import { getPublishedLink } from "../store/published-links";
import { rememberThreadDashboard, threadDashboard } from "../store/slackThreads";
import {
  dashboardListMessage,
  dashboardMessage,
  dashboardNativeMessage,
  footerBlocks,
  imageBlock,
  summarize,
} from "./blocks";
import type { SlackBlock } from "./blocks";
import { SlackApiError } from "./client";
import type { SlackClient } from "./client";
import { slackLocale, t } from "./i18n";
import { renderDashboardImage } from "./image";
import { findDashboard, helpText, parseCommand } from "./intent";
import type { SlackEvent } from "./socket";

/** What `resolveDashboardPayload` returns — the render payload for one token. */
type DashboardPayloadOf = Awaited<ReturnType<typeof resolveDashboardPayload>>;

// ── The bot ──────────────────────────────────────────────────────────────────
//
// Chat is the thinnest possible front end for what genUI already does: a
// sentence becomes a dashboard, a reply refines it. Everything here is routing —
// no new generation path, no second notion of what a dashboard is. It reuses the
// MCP surface's own resolver, so what Slack renders is exactly what a published
// page serves: published artifacts only, hydrated under the publisher.
//
// The conversational shape that matters: the ANSWER lands in a thread, and a
// reply to that thread refines the dashboard it is about. That is the whole
// reason to be in chat rather than to link out to the studio.

export interface BotDeps {
  client: SlackClient;
  /** genUI user that generations run as, and whose published set is listed. */
  principal: string;
  /** Origin for the "Open live dashboard" button; omitted ⇒ no button. */
  publicOrigin?: string;
  /**
   * Let Slack draw the charts (`data_visualization` / `table` blocks). Off ⇒
   * start from the image rendering.
   */
  native?: boolean;
  /**
   * Draw with genUI's own renderer and post it as an image. Off ⇒ the text
   * rendering, which is also where any image failure lands.
   */
  images?: boolean;
  log?: (message: string) => void;
}

/** Slack's own noise: our echo, edits, joins, and every other bot. */
export function shouldHandle(event: SlackEvent, botUserId: string): boolean {
  if (event.bot_id !== undefined) return false;
  if (event.user === botUserId) return false;
  if (event.type === "app_mention") return true;
  // Direct messages only; a plain `message` in a channel is not addressed to us.
  return event.type === "message" && event.subtype === undefined && event.channel_type === "im";
}

function publicUrl(origin: string | undefined, token: string): string | undefined {
  return origin === undefined ? undefined : `${origin.replace(/\/+$/, "")}/p/${token}`;
}

function humanError(err: unknown): string {
  if (err instanceof UserFacingError) return err.message;
  return t("Something went wrong building that. The server log has the details.");
}

export function createBot(deps: BotDeps) {
  const { client, principal } = deps;
  const log = deps.log ?? (() => {});

  /** Render a published dashboard into the thread, and bind the thread to it. */
  async function renderDashboard(input: {
    channel: string;
    threadTs: string;
    placeholderTs: string;
    token: string;
    /** Absent for an authoring lineage: it has no dashboard row to refine. */
    dashboardId?: string;
    subtitle: string;
  }): Promise<void> {
    // The bot speaks its workspace's language, not the MCP surface's default.
    const payload = await resolveDashboardPayload(input.token, slackLocale());
    const url = publicUrl(deps.publicOrigin, input.token);
    const options = {
      subtitle: input.subtitle,
      ...(url !== undefined && { publicUrl: url }),
    };

    // Three renderings, best first:
    //
    //   NATIVE — Slack draws the charts. Interactive, themed to the reader,
    //            legible on a phone, and the numbers stay selectable.
    //   IMAGE  — our own SVG, rasterised. Also carries whatever native could not
    //            take, since Slack allows two chart blocks per message.
    //   TEXT   — unicode bars and sparklines. Always works.
    //
    // Degradation is per-widget where it can be, and whole-message when Slack
    // refuses the blocks outright — which it will on any workspace without the
    // new block types, and that must not cost the answer.
    for await (const message of renderings(payload, options, input)) {
      try {
        await client.update({ channel: input.channel, ts: input.placeholderTs, ...message });
        break;
      } catch (err) {
        // `invalid_blocks` means this Slack cannot draw what we sent; anything
        // else is not a rendering problem and a simpler one will not fix it.
        const retryable =
          err instanceof SlackApiError && /invalid_blocks|invalid_arguments/.test(err.slackError);
        log(`post failed (${String(err)})${retryable ? " — trying a simpler rendering" : ""}`);
        if (!retryable) throw err;
      }
    }
    // Bind the thread only when there is something a reply could refine.
    if (input.dashboardId !== undefined) {
      await rememberThreadDashboard({
        channel: input.channel,
        threadTs: input.threadTs,
        dashboardId: input.dashboardId,
      });
    }
  }

  /** Render some widgets as one sheet and upload it; resolves to the file id. */
  async function uploadSheet(
    payload: DashboardPayloadOf,
    widgets: readonly DashboardWidget[],
    subtitle: string,
    input: { channel: string; threadTs: string }
  ): Promise<string> {
    const image = renderDashboardImage({ ...payload, widgets: [...widgets] }, { subtitle });
    const file = await client.uploadImage({
      channel: input.channel,
      threadTs: input.threadTs,
      filename: `${payload.token}.png`,
      title: payload.title,
      bytes: image.png,
    });
    return file.id;
  }

  /**
   * The renderings to try, in order. A generator, so the expensive steps — an
   * image render and an upload — only happen once the one before was refused.
   */
  async function* renderings(
    payload: DashboardPayloadOf,
    options: { subtitle: string; publicUrl?: string },
    input: { channel: string; threadTs: string }
  ): AsyncGenerator<{ text: string; blocks: SlackBlock[] }> {
    const summary = summarize(payload.widgets);

    if (deps.native !== false) {
      const native = dashboardNativeMessage(payload, options);
      const blocks = [...native.blocks];
      let dropped = native.overflow.length;

      // Whatever Slack could not draw becomes one picture in the same message,
      // so the dashboard still arrives whole.
      if (native.overflow.length > 0 && deps.images !== false) {
        const file = await uploadSheet(payload, native.overflow, options.subtitle, input).catch(
          (err) => {
            log(`overflow image failed: ${String(err)}`);
            return undefined;
          }
        );
        if (file !== undefined) {
          blocks.push(imageBlock(file, summarize(native.overflow)));
          dropped = 0;
        }
      }
      blocks.push(...footerBlocks(payload, { ...options, droppedCount: dropped }));
      yield { text: `${payload.title} — ${summary}`, blocks };
    }

    if (deps.images !== false) {
      const file = await uploadSheet(payload, payload.widgets, options.subtitle, input).catch(
        (err) => {
          log(`image render failed: ${String(err)}`);
          return undefined;
        }
      );
      if (file !== undefined) {
        yield {
          text: `${payload.title} — ${summary}`,
          blocks: [
            { type: "header", text: { type: "plain_text", text: payload.title, emoji: true } },
            imageBlock(file, `${payload.title}. ${summary}`),
            ...footerBlocks(payload, options),
          ],
        };
      }
    }

    yield dashboardMessage(payload, options);
  }

  async function handle(event: SlackEvent, botUserId: string): Promise<void> {
    if (!shouldHandle(event, botUserId)) return;
    const channel = event.channel;
    const ts = event.ts;
    if (channel === undefined || ts === undefined) return;

    // Answer in a thread: the dashboard, and every later refinement of it, stay
    // attached to the question that started them.
    const threadTs = event.thread_ts ?? ts;
    const boundDashboard =
      event.thread_ts !== undefined ? await threadDashboard(channel, event.thread_ts) : undefined;
    const command = parseCommand(event.text ?? "", boundDashboard !== undefined);

    if (command.kind === "help") {
      await client.post({
        channel,
        threadTs,
        text: t("How I can help"),
        blocks: [{ type: "section", text: { type: "mrkdwn", text: helpText() } }],
      });
      return;
    }

    if (command.kind === "list") {
      let listed: Awaited<ReturnType<typeof listPublishedDashboards>>;
      try {
        listed = await listPublishedDashboards(principal);
      } catch (err) {
        // e.g. the authoring store is not served yet (503): say so in the thread, never throw out
        log(`command list failed: ${String(err)}`);
        await client.post({ channel, threadTs, text: `:warning: ${humanError(err)}` });
        return;
      }
      await client.post({
        channel,
        threadTs,
        ...dashboardListMessage(listed.dashboards, listed.degraded),
      });
      return;
    }

    // Everything below does real work, so it says so first and edits that
    // message into the answer — a 20-second silence in chat reads as broken.
    const waiting: Record<string, string> = {
      generate: t("Building your dashboard… (this takes 20–60s)"),
      refine: t("Updating the dashboard…"),
      open: t("Fetching that dashboard…"),
    };
    const placeholder = await client.post({
      channel,
      threadTs,
      text: waiting[command.kind] ?? t("Working…"),
    });

    try {
      if (command.kind === "open") {
        const { dashboards, degraded } = await listPublishedDashboards(principal);
        const match = findDashboard(dashboards, command.query);
        if (match === undefined) {
          await client.update({
            channel,
            ts: placeholder.ts,
            text:
              degraded === "authoring-unavailable"
                ? `:warning: ${t("Some dashboards are unavailable right now (authoring data is not migrated yet).")} I couldn't find "${command.query}" among the others.`
                : `I couldn't find a published dashboard matching "${command.query}". Say \`list\` to see them.`,
          });
          return;
        }
        // A studio token resolves to a dashboard the thread can then refine; an
        // authoring lineage has no dashboard row, so that thread stays read-only.
        const link = await getPublishedLink(match.token);
        await renderDashboard({
          channel,
          threadTs,
          placeholderTs: placeholder.ts,
          token: match.token,
          ...(link !== undefined && { dashboardId: link.dashboardId }),
          subtitle: match.title,
        });
        return;
      }

      if (command.kind === "refine" && boundDashboard !== undefined) {
        const started = Date.now();
        await refineDashboard(boundDashboard, principal, command.instruction, newId("slackref"));
        // Refining moves the head; the link and this render both serve the
        // PUBLISHED checkpoint, so publish again or the change is invisible.
        const { publicToken } = await publishDashboard(boundDashboard, principal);
        if (publicToken === undefined)
          throw new UserFacingError("could not publish the update", 500);
        await renderDashboard({
          channel,
          threadTs,
          placeholderTs: placeholder.ts,
          token: publicToken,
          dashboardId: boundDashboard,
          subtitle: t("Updated in {seconds}s — “{instruction}”", {
            seconds: Math.round((Date.now() - started) / 1000),
            instruction: command.instruction,
          }),
        });
        return;
      }

      const prompt = command.kind === "refine" ? command.instruction : command.prompt;
      const started = Date.now();
      const generated = await generateDashboard(principal, prompt, newId("slackgen"));
      const { publicToken } = await publishDashboard(generated.dashboardId, principal);
      if (publicToken === undefined)
        throw new UserFacingError("could not publish the dashboard", 500);
      await renderDashboard({
        channel,
        threadTs,
        placeholderTs: placeholder.ts,
        token: publicToken,
        dashboardId: generated.dashboardId,
        subtitle: t("Built in {seconds}s — reply in this thread to change it", {
          seconds: Math.round((Date.now() - started) / 1000),
        }),
      });
    } catch (err) {
      log(`command ${command.kind} failed: ${String(err)}`);
      await client
        .update({ channel, ts: placeholder.ts, text: `:warning: ${humanError(err)}` })
        .catch(() => {});
    }
  }

  return { handle };
}
