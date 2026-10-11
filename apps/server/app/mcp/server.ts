import { timingSafeEqual } from "node:crypto";
import type * as http from "node:http";
import {
  MCP_UI_EXTENSION_ID,
  type McpServedTool,
  type McpServer,
  createMcpServer,
} from "@loom/plugin-mcp";
import { UserFacingError } from "../errors";
import { generateDashboard, publishDashboard } from "../services/dashboards";
import { newId } from "../store/db";
import {
  MCP_APPS_APP_PATH,
  MCP_APPS_PORT,
  MCP_APPS_PRINCIPAL,
  MCP_APPS_PROTOCOL_VERSION,
  MCP_APPS_TEMPLATE_PIN,
  MCP_APPS_TOKEN,
} from "../wiring";
import { type DashboardPayload, describePayload } from "./payload";
import { listPublishedDashboards, resolveDashboardPayload } from "./resolve";
import {
  DASHBOARD_DATA_TOOL,
  DASHBOARD_HOST_MIME_TYPE,
  DASHBOARD_HOST_TEMPLATE,
  DASHBOARD_HOST_URI,
  dashboardHostPin,
  verifyDashboardHostPin,
} from "./template";

// ── genUI over MCP Apps ──────────────────────────────────────────────────────
//
// Serves published genUI dashboards to any MCP host that implements the MCP Apps
// extension (`io.modelcontextprotocol/ui`) — Claude among them. The server half
// is loom's `createMcpServer` (ADR 0072 Step 2) unchanged; what genUI supplies is
// the pinned `ui://` template, the payload projection, and the tools.
//
// The three boundaries this file is responsible for:
//
//   • ACCESS — every tool serves published artifacts only, through the public
//     token namespaces, hydrated under the publisher. Nothing here can read a
//     draft, and no provider spec reaches the wire.
//   • AUDIENCE — loom defaults every request to "model" because the extension
//     gives a server no in-band signal about who is calling. A deployment that
//     proxies View traffic through a distinct path gets the strict boundary via
//     `audienceOf` below; on a single channel (what Claude does today) the
//     view-facing read tool is declared for BOTH audiences, since an app-only
//     tool on a single channel is simply unreachable.
//   • SEAM — reads are `ambient`, generation is `journaled`, so an app-originated
//     call that would create durable state is denied by default (ADR 0073).

const TOOL_LIST = "genui_list_dashboards";
const TOOL_OPEN = "genui_open_dashboard";
const TOOL_GENERATE = "genui_generate_dashboard";

const TOKEN_SCHEMA = {
  type: "object",
  properties: {
    token: {
      type: "string",
      description: "The dashboard's public token, as returned by genui_list_dashboards.",
    },
  },
  required: ["token"],
  additionalProperties: false,
} as const;

const PAYLOAD_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", const: "genui.dashboard" },
    token: { type: "string" },
    source: { type: "string", enum: ["studio", "authoring"] },
    title: { type: "string" },
    version: { type: "string" },
    fetchedAt: { type: "string" },
    locale: { type: "string" },
    strings: { type: "object" },
    widgets: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          type: { type: "string" },
          title: { type: "string" },
          span: { type: "number" },
          data: { type: "object" },
          text: { type: "string" },
          unavailable: { type: "string" },
        },
        required: ["id", "type", "span"],
      },
    },
  },
  required: [
    "kind",
    "token",
    "source",
    "title",
    "version",
    "widgets",
    "fetchedAt",
    "locale",
    "strings",
  ],
} as const;

function argOf(args: unknown, key: string): string | undefined {
  const value = (args as Record<string, unknown> | undefined)?.[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * A tool result that renders. `content` is what the MODEL reads (the iframe is
 * invisible to it), `structuredContent` is what the TEMPLATE draws — the split
 * the extension exists to make, so rich data never bloats the model's context
 * and the model is never left describing a dashboard it cannot see.
 */
function renderResult(payload: DashboardPayload): unknown {
  return {
    content: [{ type: "text", text: describePayload(payload) }],
    structuredContent: payload,
  };
}

/** The principal published listings and generation run as. */
function requirePrincipal(): string {
  if (MCP_APPS_PRINCIPAL === undefined) {
    throw new UserFacingError(
      "this genUI MCP server has no principal configured — set GENUI_MCP_APPS_PRINCIPAL to a genUI user id",
      503
    );
  }
  return MCP_APPS_PRINCIPAL;
}

function tools(): McpServedTool[] {
  return [
    {
      name: TOOL_LIST,
      description:
        "List the published genUI dashboards available to open. Returns a public token per dashboard; pass one to genui_open_dashboard to render it.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: {
        type: "object",
        properties: {
          degraded: { type: "string", enum: ["authoring-unavailable"] },
          dashboards: {
            type: "array",
            items: {
              type: "object",
              properties: {
                token: { type: "string" },
                title: { type: "string" },
                source: { type: "string", enum: ["studio", "authoring"] },
                updatedAt: { type: "string" },
              },
              required: ["token", "title", "source"],
            },
          },
        },
        required: ["dashboards"],
      },
      mode: "ambient",
      async handler() {
        return { ...(await listPublishedDashboards(requirePrincipal())) };
      },
    },

    {
      name: TOOL_OPEN,
      description:
        "Open a published genUI dashboard and render it inline: live metrics, charts and tables drawn from the dashboard's own data sources. Takes the dashboard's public token.",
      inputSchema: TOKEN_SCHEMA,
      outputSchema: PAYLOAD_SCHEMA,
      // A read of already-published data — no durable footprint (ADR 0073).
      mode: "ambient",
      ui: { resourceUri: DASHBOARD_HOST_URI, visibility: ["model"] },
      async handler(args) {
        const token = argOf(args, "token");
        if (token === undefined) throw new UserFacingError("token is required", 400);
        return renderResult(await resolveDashboardPayload(token));
      },
    },

    {
      name: DASHBOARD_DATA_TOOL,
      description:
        "Re-read a rendered dashboard's data. Called by the dashboard view itself to refresh; it returns the same payload as genui_open_dashboard.",
      inputSchema: TOKEN_SCHEMA,
      outputSchema: PAYLOAD_SCHEMA,
      mode: "ambient",
      // Both audiences by necessity, not by preference: the extension routes a
      // View's tools/call through the host on the SAME connection, so an
      // app-only tool is unreachable unless a deployment gives the app channel
      // its own path (see audienceOf). Re-reading published data is idempotent
      // and leaks nothing the open call didn't, so the model may call it too.
      ui: { resourceUri: DASHBOARD_HOST_URI, visibility: ["model", "app"] },
      async handler(args) {
        const token = argOf(args, "token");
        if (token === undefined) throw new UserFacingError("token is required", 400);
        return renderResult(await resolveDashboardPayload(token));
      },
    },

    {
      name: TOOL_GENERATE,
      description:
        "Generate a NEW genUI dashboard from a natural-language request (e.g. 'revenue by region for the last 90 days'), then render it inline. The dashboard is published so it keeps a stable public token; unpublish it from the genUI studio to revoke that link. Takes 20-60s.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "What the dashboard should show, in plain language.",
          },
        },
        required: ["prompt"],
        additionalProperties: false,
      },
      outputSchema: PAYLOAD_SCHEMA,
      // Generation writes: a dashboard, a checkpoint, a public link. That is a
      // durable fact, so it is journaled — and therefore denied to app-originated
      // callers unless a deployment authorizes them explicitly.
      mode: "journaled",
      ui: { resourceUri: DASHBOARD_HOST_URI, visibility: ["model"] },
      async handler(args) {
        const prompt = argOf(args, "prompt");
        if (prompt === undefined) throw new UserFacingError("prompt is required", 400);
        const principal = requirePrincipal();
        const generated = await generateDashboard(principal, prompt, newId("mcpgen"));
        // Publishing is what gives the result a token — the identity the view
        // refreshes through and the model can re-open later.
        const { publicToken } = await publishDashboard(generated.dashboardId, principal);
        if (publicToken === undefined) {
          throw new UserFacingError("dashboard generated but could not be published", 500);
        }
        return renderResult(await resolveDashboardPayload(publicToken));
      },
    },
  ];
}

/** The URL prefix that carries the token when a host cannot send a header. */
const TOKEN_PATH_PREFIX = "/t/";

/**
 * Split a request URL into the token it carries in its path (if any) and the
 * channel path underneath.
 *
 * A remote host is not always able to send an `Authorization` header — Claude's
 * web connectors, for one, offer a URL and OAuth and nothing in between. So the
 * secret may ride in the path instead: `/t/<token>` and `/t/<token>/app`. That
 * is the same capability-URL shape genUI already uses for published pages (an
 * unguessable token IS the grant), with the same caveat: a URL is likelier to be
 * logged or shoulder-surfed than a header, so prefer the header where the host
 * allows one.
 */
export function parseChannel(url: string | undefined): { token?: string; path: string } {
  const raw = (url ?? "/").split("?")[0];
  if (!raw.startsWith(TOKEN_PATH_PREFIX)) return { path: raw.replace(/\/+$/, "") };
  const rest = raw.slice(TOKEN_PATH_PREFIX.length);
  const slash = rest.indexOf("/");
  const token = slash === -1 ? rest : rest.slice(0, slash);
  const path = slash === -1 ? "" : rest.slice(slash);
  return { ...(token !== "" && { token }), path: path.replace(/\/+$/, "") };
}

/** Compare a presented secret without leaking its length or prefix by timing. */
function matches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Token gate: the secret may arrive as `Authorization: Bearer …` or in the path
 * (see {@link parseChannel}). Unset ⇒ open, which is only defensible bound to
 * loopback — a tunnelled port is not loopback.
 */
function authorize(req: http.IncomingMessage): boolean {
  if (MCP_APPS_TOKEN === undefined) return true;
  const header = req.headers.authorization;
  if (typeof header === "string" && header.trim().startsWith("Bearer ")) {
    return matches(header.trim().slice("Bearer ".length), MCP_APPS_TOKEN);
  }
  const { token } = parseChannel(req.url);
  return token !== undefined && matches(token, MCP_APPS_TOKEN);
}

/**
 * Which audience a request speaks for. The extension gives the server no in-band
 * signal, so the boundary has to be one the deployment draws: traffic on
 * `${MCP_APPS_APP_PATH}` is the app channel, everything else is the model.
 * A host that proxies View calls on the model path is therefore treated as the
 * model — deliberately the conservative direction (loom's default).
 */
function audienceOf(req: http.IncomingMessage): "model" | "app" {
  return parseChannel(req.url).path === MCP_APPS_APP_PATH ? "app" : "model";
}

export interface GenuiMcpServer extends McpServer {
  /** The template pin actually served — log it, review it, then pin it in config. */
  readonly pin: string;
}

/**
 * Build the genUI MCP Apps server. Verifies the template pin when one is
 * configured, so markup that was never reviewed cannot reach a host that
 * prefetched the reviewed version.
 */
export function createGenuiMcpServer(port: number = MCP_APPS_PORT): GenuiMcpServer {
  const pin =
    MCP_APPS_TEMPLATE_PIN !== undefined
      ? verifyDashboardHostPin(MCP_APPS_TEMPLATE_PIN)
      : dashboardHostPin();

  const server = createMcpServer({
    port,
    protocolVersion: MCP_APPS_PROTOCOL_VERSION,
    serverInfo: { name: "genui", version: "0.0.1" },
    resources: [
      {
        uri: DASHBOARD_HOST_URI,
        name: "genUI dashboard",
        description:
          "Renders a genUI dashboard — metrics, time series, bar charts, tables and notes — from a declarative payload. Static and content-pinned; ships no per-dashboard code.",
        mimeType: DASHBOARD_HOST_MIME_TYPE,
        text: DASHBOARD_HOST_TEMPLATE,
        // No `csp` domains: the template fetches nothing, so the host's
        // restrictive default (`default-src 'none'`) is exactly right.
        meta: { prefersBorder: false },
      },
    ],
    tools: tools(),
    authorize,
    audienceOf,
    // Transport-level failures now answer the caller with an opaque `errorId` and
    // nothing else (loom hardened this so an unauthenticated caller cannot read a
    // Postgres constraint or a filesystem path out of a 500). This callback is the
    // ONLY place the real error surfaces — without it the detail is discarded and
    // an operator holding an errorId has nothing to grep for.
    //
    // Not the path a failing TOOL takes: that is an in-band `isError` result
    // carrying the tool's own message, which is what lets a model react to it.
    onError: (errorId, err) => {
      console.error(`[genui] mcp-apps transport error ${errorId}:`, err);
    },
    // App-originated journaled calls stay denied (loom's default): a View must
    // not be able to spend LLM budget or mint public links on the flow's authority.
  });

  return Object.assign(server, { pin });
}

export {
  DASHBOARD_HOST_URI,
  MCP_UI_EXTENSION_ID,
  TOOL_GENERATE,
  TOOL_LIST,
  TOOL_OPEN,
  DASHBOARD_DATA_TOOL,
};
