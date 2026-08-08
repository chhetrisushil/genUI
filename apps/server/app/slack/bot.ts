import { UserFacingError } from "../errors";
import { listPublishedDashboards, resolveDashboardPayload } from "../mcp/resolve";
import { generateDashboard, publishDashboard, refineDashboard } from "../services/dashboards";
import { newId } from "../store/db";
import { getPublishedLink } from "../store/published-links";
import { rememberThreadDashboard, threadDashboard } from "../store/slackThreads";
import { dashboardImageMessage, dashboardListMessage, dashboardMessage } from "./blocks";
import type { SlackClient } from "./client";
import { renderDashboardImage } from "./image";
import { HELP_TEXT, findDashboard, parseCommand } from "./intent";
import type { SlackEvent } from "./socket";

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
   * Draw the dashboard as an image. Off ⇒ the text rendering, which is also
   * what any image failure falls back to.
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
  return "Something went wrong building that. The server log has the details.";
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
    const payload = await resolveDashboardPayload(input.token);
    const url = publicUrl(deps.publicOrigin, input.token);
    const options = {
      subtitle: input.subtitle,
      ...(url !== undefined && { publicUrl: url }),
    };

    // Picture first, words if anything about the picture fails. A dashboard that
    // arrives as text is a worse answer; a dashboard that never arrives because
    // a font was missing or an upload timed out is not an answer at all.
    let message = dashboardMessage(payload, options);
    if (deps.images !== false) {
      try {
        const image = renderDashboardImage(payload, { subtitle: input.subtitle });
        const file = await client.uploadImage({
          channel: input.channel,
          threadTs: input.threadTs,
          filename: `${payload.token}.png`,
          title: payload.title,
          bytes: image.png,
        });
        message = dashboardImageMessage(payload, file.id, options);
      } catch (err) {
        log(`image render failed, falling back to text: ${String(err)}`);
      }
    }
    await client.update({ channel: input.channel, ts: input.placeholderTs, ...message });
    // Bind the thread only when there is something a reply could refine.
    if (input.dashboardId !== undefined) {
      await rememberThreadDashboard({
        channel: input.channel,
        threadTs: input.threadTs,
        dashboardId: input.dashboardId,
      });
    }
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
        text: "How I can help",
        blocks: [{ type: "section", text: { type: "mrkdwn", text: HELP_TEXT } }],
      });
      return;
    }

    if (command.kind === "list") {
      const dashboards = await listPublishedDashboards(principal);
      await client.post({ channel, threadTs, ...dashboardListMessage(dashboards) });
      return;
    }

    // Everything below does real work, so it says so first and edits that
    // message into the answer — a 20-second silence in chat reads as broken.
    const waiting: Record<string, string> = {
      generate: "Building your dashboard… (this takes 20–60s)",
      refine: "Updating the dashboard…",
      open: "Fetching that dashboard…",
    };
    const placeholder = await client.post({
      channel,
      threadTs,
      text: waiting[command.kind] ?? "Working…",
    });

    try {
      if (command.kind === "open") {
        const dashboards = await listPublishedDashboards(principal);
        const match = findDashboard(dashboards, command.query);
        if (match === undefined) {
          await client.update({
            channel,
            ts: placeholder.ts,
            text: `I couldn't find a published dashboard matching "${command.query}". Say \`list\` to see them.`,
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
          subtitle: `Updated in ${Math.round((Date.now() - started) / 1000)}s — “${command.instruction}”`,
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
        subtitle: `Built in ${Math.round((Date.now() - started) / 1000)}s — reply in this thread to change it`,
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
