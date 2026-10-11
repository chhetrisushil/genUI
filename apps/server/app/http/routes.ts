import { randomUUID } from "node:crypto";
import type * as http from "node:http";
import { messageOf } from "@genui/i18n";
import { type TranslateFn, msg } from "@genui/i18n";
import { SOURCE_LOCALE } from "@genui/i18n";
import type {
  CanonicalDataShape,
  CreateExperimentRequest,
  DashboardDetail,
  ExperienceWire,
  ForkResponse,
  GenerateRequest,
  HydrateRequest,
  LayoutOp,
  LoginRequest,
  NavItem,
  PatchLayoutRequest,
  PublicNavItem,
  PublicPageResponse,
  RefineRequest,
  RemapRequest,
  ServeVariantResponse,
  ShareRequest,
  SharedViewResponse,
  StyleGuide,
  StyleTokens,
} from "@genui/shared";
import { STYLE_TOKEN_VARS } from "@genui/shared";
import { getChat } from "../chat/surface";
import type { DomainMcpServer } from "../domain/mcpServer";
import { serverI18n } from "../i18n";
import {
  localizationReport,
  recordLocalizationEvent,
  resetLocalizationTelemetry,
} from "../observability/localization";
import { profileReport, resetProfile } from "../profile";
import * as access from "../services/access";
import * as authoring from "../services/blueprints";
import * as codegen from "../services/codegen";
import * as svc from "../services/dashboards";
import { UserFacingError } from "../services/dashboards";
import { checkpointTitle, experienceWire, servedWire } from "../services/experience";
import * as experiments from "../services/experiments";
import * as governance from "../services/governance";
import * as authhydrate from "../services/hydrate";
import * as ingest from "../services/ingest";
import { compatLayout } from "../services/legacyWire";
import * as publish from "../services/publish";
import { releaseManifest } from "../services/release-locales";
import { isSourceLocale } from "../services/translate";
import {
  localizeChat,
  localizeData,
  localizeGenerated,
  localizeHydration,
} from "../services/translate";
import * as userComponents from "../services/userComponents";
import { chatFor, checkpointLabel } from "../services/viewerText";
import {
  createApplication,
  getApplication,
  getApplicationBySlug,
  getApplicationStyleForPage,
  getApplicationViewerAuth,
  listApplications,
  setNav,
  setStyle,
  setViewerAuth,
} from "../store/applications";
import {
  getLineage as getBlueprintLineage,
  getVersion as getBlueprintVersion,
} from "../store/blueprints";
import * as comments from "../store/comments";
import * as store from "../store/dashboards";
import { newId } from "../store/db";
import { generationBaseline } from "../store/generationOutcomes";
import { addNotification, listNotifications, markNotificationsRead } from "../store/notifications";
import { getPublishedLink, getPublishedLinkByDashboard } from "../store/published-links";
import { getShare, listShares, revokeShare } from "../store/shares";
import { getUser, listUsers, setPasswordHash } from "../store/users";
import {
  EXTERNAL_VIEWER_PREFIX,
  clearViewerScope,
  registerViewerScope,
} from "../store/viewerScope";
import * as a2ui from "../surface/a2uiEgress";
import { getAgentSurface } from "../surface/agentSurface";
import { AUTH_MODE, hashPassword, isAdmin, login, revoke, tokenOf, userIdFor } from "./auth";
import { healthCheck } from "./health";
import { addClient, pushEvent, removeClient } from "./sse";
import { verifyViewerToken } from "./viewerToken";

export interface RouteContext {
  mcp: DomainMcpServer;
}

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * Translate the `error` field of a response body, leaving everything else alone.
 *
 * Error text is written inline at ~50 route sites as English catalogue keys. Doing
 * this in the response writer rather than at each site is what makes it impossible
 * to add a 51st that quietly ships untranslated — and it costs one string lookup on
 * the paths that have an error, none on the paths that do not.
 */
function localizeError(body: unknown, t: TranslateFn): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "string") return body;
  return { ...(body as Record<string, unknown>), error: t(error) };
}

// Cross-origin + framing headers for the public page-serving routes so an external
// web app can fetch/iframe a published page. `frame-ancestors` (CSP) — NOT
// X-Frame-Options, which has no allow-list — is what actually permits embedding.
// Open (`*`) for the MVP; a per-application allow-list is deferred.
function publicCors(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Content-Security-Policy", "frame-ancestors *");
}

/** Max accepted request body. Bounds memory per request (a hostile or buggy
 * client can't stream an unbounded body into memory). */
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

/** Client localization reports are capped per request; the reporter batches. */
const MAX_CLIENT_EVENTS = 50;
const CLIENT_EVENT_KINDS = new Set([
  "key_missing",
  "invalid_message",
  "format_error",
  "resource_unavailable",
]);

function parseBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let aborted = false;
    req.on("data", (c: Uint8Array) => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        aborted = true;
        reject(new UserFacingError("request body too large", 413));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (aborted) return;
      try {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolve(text.length > 0 ? (JSON.parse(text) as unknown) : {});
      } catch {
        reject(new UserFacingError("invalid JSON body", 400));
      }
    });
    req.on("error", reject);
  });
}

/** Share token for guest (non-owner) access: header or ?share= query. */
function shareTokenOf(req: http.IncomingMessage, url: URL): string | undefined {
  const header = req.headers["x-share-token"];
  if (typeof header === "string" && header.length > 0) return header;
  return url.searchParams.get("share") ?? undefined;
}

/** The A2UI view's data for a LIVE viewer: the checkpoint's providers run as them. Kept out of the
 * route body on purpose — a frozen-aware route (snapshotGuard.test.ts) may name no hydrate call,
 * so a snapshot recipient (whose data is the stored snapshot's) cannot reach live data by editing
 * the route. The caller must not use this for a snapshot recipient. */
function liveViewerData(
  head: store.CheckpointRecord,
  userId: string
): Promise<Record<string, CanonicalDataShape>> {
  return svc.hydrateAll(head, userId);
}

export function createApiRouter(
  ctx: RouteContext
): (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean> {
  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    if (!path.startsWith("/api/")) return false;

    // The request's locale, resolved once per request. `?locale=` outranks the
    // header so a link can pin a language (published pages are opened by people
    // whose browser settings we do not control).
    const { locale, t } = serverI18n.forRequest(
      req.headers,
      url.searchParams.get("locale") ?? undefined
    );

    // Deliberately shadows the module-level writer for the whole router body: every
    // `json(res, 4xx, { error: … })` below goes through the request's locale without
    // each site having to remember. Non-error bodies pass through untouched.
    const json = (res: http.ServerResponse, status: number, body: unknown): void =>
      writeJson(res, status, localizeError(body, t));

    const handle = async (fn: Handler) => {
      try {
        await fn(req, res);
      } catch (err) {
        if (err instanceof UserFacingError) {
          // UserFacingError messages are written as English catalogue keys and
          // thrown from deep in the service and store layers, where no request —
          // and so no locale — is in scope. Translating at this one boundary is
          // what makes them localizable without threading a locale through all
          // ~90 throw sites. An untranslated key still renders as its English self.
          json(res, err.status, { error: t(err.message) });
        } else {
          // Never leak internal error text (DB/constraint/LLM detail) to clients.
          //
          // The id is what makes that silence diagnosable: the response says nothing
          // useful by design, so without a correlation key a user reporting "it broke"
          // gives an operator no way to find which of the day's errors was theirs. Same
          // reasoning loom applies to its own 500s — the id is the whole point, because
          // it makes the response traceable without making it informative.
          const errorId = randomUUID();
          console.error(`[api] ${method} ${path} failed (errorId: ${errorId}):`, err);
          if (!res.headersSent) json(res, 500, { error: msg("internal error"), errorId });
        }
      }
      return true;
    };

    // ── Public endpoints ────────────────────────────────────────────────────
    if (method === "GET" && path === "/api/health") {
      return handle(async () => {
        const report = await healthCheck();
        json(res, report.status === "ok" ? 200 : 503, report);
      });
    }

    // Localization gaps the SERVER cannot see: a chrome string with no catalogue
    // entry, a value the reader's Intl refused to format. Unauthenticated on
    // purpose — a published page has no session, and those readers are exactly
    // the ones whose language is most likely to be missing.
    //
    // Which makes the body untrusted. Rather than rate-limit free text, the keys
    // are checked against the SOURCE catalogue: a report can only ever name a
    // string this build actually ships, so the input is a bounded enumeration
    // and an attacker cannot invent entries to bury the real ones.
    if (method === "POST" && path === "/api/observability/localization") {
      return handle(async () => {
        const body = (await parseBody(req)) as {
          locale?: unknown;
          events?: unknown;
        };
        const locale = typeof body.locale === "string" ? body.locale.slice(0, 35) : "";
        const events = Array.isArray(body.events) ? body.events.slice(0, MAX_CLIENT_EVENTS) : [];
        if (locale !== "" && !isSourceLocale(locale)) {
          const known = serverI18n.catalog(SOURCE_LOCALE);
          for (const raw of events) {
            if (raw === null || typeof raw !== "object") continue;
            const event = raw as { kind?: unknown; key?: unknown; detail?: unknown };
            if (!CLIENT_EVENT_KINDS.has(event.kind as string)) continue;
            const key = typeof event.key === "string" ? event.key : undefined;
            if (key !== undefined && !(key in known)) continue;
            recordLocalizationEvent({
              kind: event.kind as "key_missing",
              locale,
              ...(key !== undefined && { key }),
            });
          }
        }
        // 204: the reporter uses sendBeacon and never reads a response.
        res.writeHead(204).end();
      });
    }

    if (method === "POST" && path === "/api/auth/login") {
      return handle(async () => {
        const body = (await parseBody(req)) as LoginRequest;
        const result = await login(
          String(body.userId ?? ""),
          typeof body.password === "string" ? body.password : undefined
        );
        if (!result) return json(res, 401, { error: msg("invalid credentials") });
        json(res, 200, result);
      });
    }

    if (method === "POST" && path === "/api/auth/logout") {
      return handle(async () => {
        const token = tokenOf(req);
        if (token !== undefined) await revoke(token);
        json(res, 200, { ok: true });
      });
    }
    // The user directory backs the demo login picker, which must load BEFORE
    // anyone is authenticated — so it's public in open (demo) mode. In password
    // mode there's no picker (login is credential-based), so it requires auth to
    // avoid enumerating users.
    if (method === "GET" && path === "/api/users") {
      return handle(async () => {
        if (AUTH_MODE === "password" && userIdFor(req) === undefined) {
          return json(res, 401, { error: msg("not authenticated") });
        }
        json(res, 200, { users: await listUsers() });
      });
    }

    // ── Public page serving (login-free) ─────────────────────────────────────
    // Renders a PUBLISHED blueprint for linking/iframing into an external web app's
    // navigation. Sits ABOVE the auth gate; the unguessable published-link token is
    // the access grant. Data hydrates under the PUBLISHER's identity (not the
    // anonymous viewer) — publishing is an explicit "expose this data slice" act.
    if (path.startsWith("/api/public/")) {
      publicCors(res);
      if (method === "OPTIONS") {
        res.writeHead(204).end();
        return true;
      }
    }
    const publicPageMatch = /^\/api\/public\/pages\/([^/]+)$/.exec(path);
    if (method === "GET" && publicPageMatch) {
      return handle(async () => {
        const link = await getPublishedLink(publicPageMatch[1]);
        const dash = link && (await store.getDashboard(link.dashboardId));
        const checkpoint =
          dash?.publishedCheckpointId && (await store.getCheckpoint(dash.publishedCheckpointId));
        if (!link || !checkpoint) return json(res, 404, { error: msg("page not found") });
        // The page's application brand tokens, so the embed renders on-brand.
        const style = dash.applicationId
          ? await getApplicationStyleForPage(dash.applicationId)
          : undefined;
        // Tell the embed whether it must attach a per-viewer token to hydrate.
        const viewerAuth = dash.applicationId
          ? await getApplicationViewerAuth(dash.applicationId)
          : undefined;
        // The published checkpoint's compiled Blueprint, handle inventory and dashboard fields —
        // compiled for the publisher, whose components these are. The wire is ALL a viewer gets:
        // no legacy layout rides beside it (slice 6.2, R1).
        const wire = await servedWire(checkpoint, link.publisherId, locale);
        json(res, 200, {
          dashboardId: link.dashboardId,
          title: wire.dashboard.title,
          ...wire,
          ...(style && { style }),
          ...(viewerAuth?.required && { requiresViewerToken: true }),
        } satisfies PublicPageResponse);
      });
    }
    const publicHydrateMatch = /^\/api\/public\/pages\/([^/]+)\/hydrate$/.exec(path);
    if (method === "POST" && publicHydrateMatch) {
      return handle(async () => {
        const link = await getPublishedLink(publicHydrateMatch[1]);
        const dash = link && (await store.getDashboard(link.dashboardId));
        if (!link || !dash?.publishedCheckpointId)
          return json(res, 404, { error: msg("page not found") });
        const body = (await parseBody(req)) as {
          requests?: HydrateRequest["requests"];
          timeRange?: HydrateRequest["timeRange"];
          params?: HydrateRequest["params"];
        };

        // Per-viewer scoping (NFR3): when the owning application requires a viewer
        // token, hydrate under the EXTERNAL viewer's asserted regions instead of the
        // publisher's. Otherwise keep the publisher-scoped model (backward compat).
        let viewerId = link.publisherId;
        let externalViewer: string | undefined;
        const applicationId = dash.applicationId;
        const viewerAuth = applicationId
          ? await getApplicationViewerAuth(applicationId)
          : undefined;
        if (applicationId !== undefined && viewerAuth?.required) {
          const raw = req.headers["x-viewer-token"];
          const viewerToken = typeof raw === "string" ? raw : undefined;
          if (viewerToken === undefined || viewerAuth.secret === undefined) {
            return json(res, 401, { error: msg("viewer token required") });
          }
          const claims = verifyViewerToken(viewerToken, viewerAuth.secret, applicationId);
          if (claims === undefined) return json(res, 401, { error: msg("invalid viewer token") });
          // Opaque, unique-per-request id → __user for the hydrate; its regions come
          // from the verified token, registered for the resolver, cleared after.
          externalViewer = `${EXTERNAL_VIEWER_PREFIX}${applicationId}:${newId("v")}`;
          registerViewerScope(externalViewer, claims.regions);
          viewerId = externalViewer;
        }

        // Hydrate the PUBLISHED checkpoint. Because the published checkpoint != head,
        // isHead is false → read-only (no repair persistence); hydrate filters to the
        // requested opaque handles only.
        try {
          json(
            res,
            200,
            localizeHydration(
              await svc.hydrate(
                {
                  batchId: newId("pubhyd"),
                  dashboardId: link.dashboardId,
                  checkpointId: dash.publishedCheckpointId,
                  ...(body.timeRange !== undefined && { timeRange: body.timeRange }),
                  ...(body.params !== undefined && { params: body.params }),
                  requests: body.requests ?? [],
                },
                viewerId,
                locale,
                // A public page is a viewer, even of the head: report-and-proceed, never a repair.
                "none"
              ),
              locale,
              t
            )
          );
        } finally {
          if (externalViewer !== undefined) clearViewerScope(externalViewer);
        }
      });
    }
    const publicNavMatch = /^\/api\/public\/apps\/([^/]+)\/nav$/.exec(path);
    if (method === "GET" && publicNavMatch) {
      return handle(async () => {
        const application = await getApplicationBySlug(publicNavMatch[1]);
        if (!application) return json(res, 404, { error: msg("application not found") });
        const nav: PublicNavItem[] = [];
        for (const item of application.nav) {
          const pubLink = await getPublishedLinkByDashboard(item.dashboardId);
          const d = pubLink && (await store.getDashboard(item.dashboardId));
          const cp =
            d?.publishedCheckpointId && (await store.getCheckpoint(d.publishedCheckpointId));
          if (!pubLink || !cp) continue; // skip unpublished / dangling entries
          nav.push({
            label: item.label,
            title: await checkpointTitle(cp, d.title),
            token: pubLink.token,
          });
        }
        json(res, 200, { nav });
      });
    }

    // Login-free public render of an authoring blueprint's production version.
    // Above the auth gate; the unguessable token is the access grant.
    const authPublicMatch = /^\/api\/authoring\/public\/([^/]+)$/.exec(path);
    if (authPublicMatch && method === "GET") {
      publicCors(res);
      // A published blueprint is opened by people outside the organisation, so the
      // visitor's own Accept-Language (or a ?locale= on the link) decides.
      return handle(async () =>
        json(res, 200, await publish.publicPayload(authPublicMatch[1], locale))
      );
    }

    // ── Everything below requires a user ────────────────────────────────────
    const userId = userIdFor(req);
    if (userId === undefined) {
      json(res, 401, { error: msg("not authenticated") });
      return true;
    }
    const shareToken = shareTokenOf(req, url);

    // ── Authoring platform: version-controlled blueprints (developer workflow) ─
    // Fork, history scrub, rebase, and merge over a content-addressed version
    // store + an append-only operation log. Every route is owner-scoped; an
    // unowned/unknown lineage returns 404 so ids aren't probeable.
    const requireOwnedBlueprint = async (id: string): Promise<void> => {
      const lineage = await getBlueprintLineage(id);
      if (!lineage || lineage.ownerId !== userId) {
        throw new UserFacingError("blueprint not found", 404);
      }
    };
    if (path === "/api/authoring/blueprints" && method === "GET") {
      return handle(async () =>
        json(res, 200, { blueprints: await authoring.listBlueprints(userId) })
      );
    }
    if (path === "/api/authoring/blueprints" && method === "POST") {
      return handle(async () => {
        const body = (await parseBody(req)) as {
          title?: string;
          sourceKind?: authoring.BlueprintView["lineage"]["sourceKind"];
        };
        const title = String(body.title ?? "").trim() || "Untitled blueprint";
        json(
          res,
          200,
          await authoring.createBlueprint({
            ownerId: userId,
            title,
            ...(body.sourceKind && { sourceKind: body.sourceKind }),
          })
        );
      });
    }
    // Tools an author can bind a widget to (built-in reshaper exists for the type).
    if (path === "/api/authoring/tools" && method === "GET") {
      return handle(async () => {
        const component = url.searchParams.get("component") ?? "";
        json(res, 200, { tools: await authhydrate.compatibleTools(component) });
      });
    }
    if (path === "/api/authoring/ingest" && method === "POST") {
      return handle(async () => {
        const body = (await parseBody(req)) as {
          kind?: ingest.IngestKind;
          title?: string;
          figma?: unknown;
          text?: string;
          imageBase64?: string;
          mimeType?: string;
        };
        if (
          body.kind !== "figma" &&
          body.kind !== "prd" &&
          body.kind !== "prompt" &&
          body.kind !== "screenshot"
        ) {
          return json(res, 400, { error: msg("kind must be one of figma|prd|prompt|screenshot") });
        }
        json(
          res,
          200,
          await ingest.ingestBlueprint({
            ownerId: userId,
            kind: body.kind,
            ...(body.title && { title: body.title }),
            ...(body.figma !== undefined && { figma: body.figma }),
            ...(body.text && { text: body.text }),
            ...(body.imageBase64 && { imageBase64: body.imageBase64 }),
            ...(body.mimeType && { mimeType: body.mimeType }),
          })
        );
      });
    }
    if (path === "/api/authoring/merge" && method === "POST") {
      return handle(async () => {
        const body = (await parseBody(req)) as {
          ourVersion?: string;
          theirVersion?: string;
          title?: string;
        };
        if (!body.ourVersion || !body.theirVersion)
          return json(res, 400, { error: msg("ourVersion and theirVersion are required") });
        // Both operands must sit in a lineage the caller owns.
        for (const v of [body.ourVersion, body.theirVersion]) {
          const ver = await getBlueprintVersion(v);
          if (!ver) return json(res, 404, { error: msg("version not found") });
          await requireOwnedBlueprint(ver.blueprintId);
        }
        json(
          res,
          200,
          await authoring.mergeBlueprints({
            ourVersion: body.ourVersion,
            theirVersion: body.theirVersion,
            ownerId: userId,
            author: userId,
            ...(body.title && { title: body.title }),
          })
        );
      });
    }
    const versionMatch = /^\/api\/authoring\/versions\/([^/]+)$/.exec(path);
    if (versionMatch && method === "GET") {
      return handle(async () => {
        const ver = await getBlueprintVersion(versionMatch[1]);
        if (!ver) return json(res, 404, { error: msg("version not found") });
        await requireOwnedBlueprint(ver.blueprintId);
        json(res, 200, ver);
      });
    }
    // Approval vote is gated by APPROVER MEMBERSHIP (enforced in the service),
    // not blueprint ownership — an external approver must be able to vote on a
    // lineage they don't own.
    const voteMatch = /^\/api\/authoring\/approvals\/([^/]+)\/vote$/.exec(path);
    if (voteMatch && method === "POST") {
      return handle(async () => {
        const body = (await parseBody(req)) as { decision?: string; comment?: string };
        if (body.decision !== "approve" && body.decision !== "reject") {
          return json(res, 400, { error: msg("decision must be 'approve' or 'reject'") });
        }
        json(
          res,
          200,
          await governance.castVote({
            approvalId: voteMatch[1],
            approver: userId,
            decision: body.decision,
            ...(body.comment && { comment: body.comment }),
          })
        );
      });
    }
    const bpMatch =
      /^\/api\/authoring\/blueprints\/([^/]+)(\/op|\/refine|\/fork|\/scrub|\/rebase|\/presubmit|\/governance|\/approvals|\/promote|\/rollback|\/publish|\/bind-tool|\/hydrate|\/release-locales)?$/.exec(
        path
      );
    if (bpMatch) {
      const id = bpMatch[1];
      const sub = bpMatch[2];
      if (method === "GET" && sub === undefined) {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          json(res, 200, await authoring.graphOf(id));
        });
      }
      if (method === "POST" && sub === "/op") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { op?: unknown; expectedHead?: string };
          if (body.op === undefined) return json(res, 400, { error: msg("op is required") });
          const result = await authoring.applyOp({
            blueprintId: id,
            op: body.op as Parameters<typeof authoring.applyOp>[0]["op"],
            author: userId,
            ...(body.expectedHead && { expectedHead: body.expectedHead }),
          });
          json(res, result.ok ? 200 : 422, result);
        });
      }
      if (method === "POST" && sub === "/refine") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { instruction?: string };
          if (!body.instruction?.trim())
            return json(res, 400, { error: msg("instruction is required") });
          const result = await authoring.refineBlueprint({
            blueprintId: id,
            instruction: body.instruction.trim(),
            author: userId,
          });
          json(res, result.ok ? 200 : 422, result);
        });
      }
      if (method === "POST" && sub === "/fork") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { atVersion?: string; title?: string };
          json(
            res,
            200,
            await authoring.forkBlueprint({
              blueprintId: id,
              ownerId: userId,
              ...(body.atVersion && { atVersion: body.atVersion }),
              ...(body.title && { title: body.title }),
            })
          );
        });
      }
      if (method === "POST" && sub === "/scrub") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { uptoSeq?: number };
          json(
            res,
            200,
            await authoring.scrubBlueprint({
              blueprintId: id,
              ...(typeof body.uptoSeq === "number" && { uptoSeq: body.uptoSeq }),
            })
          );
        });
      }
      if (method === "POST" && sub === "/rebase") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { ontoVersion?: string; title?: string };
          if (!body.ontoVersion) return json(res, 400, { error: msg("ontoVersion is required") });
          const result = await authoring.rebaseBlueprint({
            blueprintId: id,
            ontoVersion: body.ontoVersion,
            ownerId: userId,
            author: userId,
            ...(body.title && { title: body.title }),
          });
          json(res, result.ok ? 200 : 422, result);
        });
      }
      // ── Governance: presubmit → approval → promote ──────────────────────────
      if (method === "GET" && sub === "/governance") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          json(res, 200, await governance.governanceView(id));
        });
      }
      if (method === "POST" && sub === "/presubmit") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { versionHash?: string };
          const versionHash = body.versionHash ?? (await authoring.graphOf(id)).head.versionHash;
          json(
            res,
            200,
            await governance.runPresubmit({ blueprintId: id, versionHash, actor: userId })
          );
        });
      }
      if (method === "POST" && sub === "/approvals") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as {
            versionHash?: string;
            quorum?: number;
            approvers?: string[];
          };
          const versionHash = body.versionHash ?? (await authoring.graphOf(id)).head.versionHash;
          const result = await governance.submitForApproval({
            blueprintId: id,
            versionHash,
            createdBy: userId,
            ...(typeof body.quorum === "number" && { requiredQuorum: body.quorum }),
            ...(Array.isArray(body.approvers) && { approvers: body.approvers }),
          });
          json(res, result.ok ? 200 : 422, result);
        });
      }
      // Locale readiness for this version, BEFORE anyone hits the block. A gate
      // whose answer is only discoverable by tripping it is a gate people learn
      // to route around.
      if (method === "GET" && sub === "/release-locales") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const versionHash =
            typeof url.searchParams.get("versionHash") === "string" &&
            url.searchParams.get("versionHash") !== ""
              ? (url.searchParams.get("versionHash") as string)
              : (await authoring.graphOf(id)).head.versionHash;
          const version = await getBlueprintVersion(versionHash);
          if (version === undefined) return json(res, 404, { error: msg("version not found") });
          json(res, 200, releaseManifest(version));
        });
      }
      if (method === "POST" && sub === "/promote") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { versionHash?: string };
          const versionHash = body.versionHash ?? (await authoring.graphOf(id)).head.versionHash;
          json(res, 200, {
            production: await governance.promote({ blueprintId: id, versionHash, actor: userId }),
          });
        });
      }
      if (method === "POST" && sub === "/rollback") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { versionHash?: string };
          if (!body.versionHash) return json(res, 400, { error: msg("versionHash is required") });
          json(res, 200, {
            production: await governance.rollback({
              blueprintId: id,
              versionHash: body.versionHash,
              actor: userId,
            }),
          });
        });
      }
      if (method === "POST" && sub === "/publish") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          json(res, 200, await publish.publishBlueprint({ blueprintId: id, publisherId: userId }));
        });
      }
      // ── Live-data hydration ─────────────────────────────────────────────────
      if (method === "POST" && sub === "/bind-tool") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { nodeId?: string; toolName?: string };
          if (!body.nodeId || !body.toolName) {
            return json(res, 400, { error: msg("nodeId and toolName are required") });
          }
          const result = await authhydrate.bindToolProvider({
            blueprintId: id,
            nodeId: body.nodeId,
            toolName: body.toolName,
            author: userId,
          });
          json(res, result.ok ? 200 : 422, result);
        });
      }
      if (method === "POST" && sub === "/hydrate") {
        return handle(async () => {
          await requireOwnedBlueprint(id);
          const body = (await parseBody(req)) as { versionHash?: string; handles?: string[] };
          const versionHash = body.versionHash ?? (await authoring.graphOf(id)).head.versionHash;
          json(
            res,
            200,
            await authhydrate.hydrateBlueprint({
              versionHash,
              principal: userId,
              ...(Array.isArray(body.handles) && { handles: body.handles }),
            })
          );
        });
      }
    }

    // ── Developer console: applications + navigation (owner-scoped) ──────────
    if (method === "GET" && path === "/api/applications") {
      return handle(async () => json(res, 200, { applications: await listApplications(userId) }));
    }
    if (method === "POST" && path === "/api/applications") {
      return handle(async () => {
        const body = (await parseBody(req)) as { name?: string; slug?: string };
        const name = String(body.name ?? "").trim();
        const slug = String(body.slug ?? "")
          .trim()
          .toLowerCase();
        if (name.length === 0 || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
          return json(res, 400, { error: msg("a name and a url-safe slug are required") });
        }
        try {
          json(res, 200, { id: await createApplication({ ownerId: userId, name, slug }) });
        } catch {
          json(res, 409, { error: msg("that slug is already taken") });
        }
      });
    }
    const appMatch = /^\/api\/applications\/([^/]+)(\/pages|\/nav|\/style|\/viewer-auth)?$/.exec(
      path
    );
    if (appMatch) {
      const applicationId = appMatch[1];
      const sub = appMatch[2];
      // Owner-gate every application sub-route (a non-owner gets 404, not 403, so an
      // app's existence isn't probeable by id).
      const requireOwnedApp = async () => {
        const application = await getApplication(applicationId);
        if (!application || application.ownerId !== userId) {
          throw new UserFacingError("application not found", 404);
        }
        return application;
      };
      if (method === "GET" && sub === undefined) {
        return handle(async () => json(res, 200, await requireOwnedApp()));
      }
      if (method === "GET" && sub === "/pages") {
        return handle(async () => {
          await requireOwnedApp();
          json(res, 200, { pages: await store.listPages(applicationId) });
        });
      }
      if (method === "POST" && sub === "/nav") {
        return handle(async () => {
          await requireOwnedApp();
          const body = (await parseBody(req)) as { nav?: NavItem[] };
          await setNav(applicationId, Array.isArray(body.nav) ? body.nav : []);
          json(res, 200, { ok: true });
        });
      }
      if (method === "POST" && sub === "/style") {
        return handle(async () => {
          await requireOwnedApp();
          const body = (await parseBody(req)) as StyleGuide;
          // Whitelist token keys (no arbitrary CSS-property injection) + bound values.
          const tokens: StyleTokens = {};
          for (const k of Object.keys(STYLE_TOKEN_VARS) as (keyof StyleTokens)[]) {
            const v = body.tokens?.[k];
            if (typeof v === "string" && v.length > 0 && v.length <= 64) tokens[k] = v;
          }
          const style: StyleGuide = {
            tokens,
            ...(typeof body.guide === "string" && { guide: body.guide.slice(0, 4000) }),
          };
          await setStyle(applicationId, style);
          json(res, 200, { ok: true });
        });
      }
      // Per-viewer auth config (NFR3). The secret is WRITE-ONLY here and never
      // returned by any read route — set it once, then the embedding app signs
      // viewer tokens with the same value. `secret:""`/null clears it.
      if (method === "POST" && sub === "/viewer-auth") {
        return handle(async () => {
          await requireOwnedApp();
          const body = (await parseBody(req)) as { required?: boolean; secret?: string | null };
          const update: { required?: boolean; secret?: string | null } = {};
          if (typeof body.required === "boolean") update.required = body.required;
          if (body.secret === null) update.secret = null;
          else if (typeof body.secret === "string") update.secret = body.secret.slice(0, 512);
          await setViewerAuth(applicationId, update);
          json(res, 200, { ok: true });
        });
      }
    }

    // The ops/admin tool hooks require an admin (they mutate global MCP tool
    // state and fan out fleet-wide notifications).
    if (method === "POST" && path === "/api/admin/tools/add-forecast") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        json(res, 200, { added: ctx.mcp.addForecastTool(), tool: "sales.forecast" });
      });
    }
    if (method === "POST" && path === "/api/admin/tools/drift-summary") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        json(res, 200, { drifted: ctx.mcp.driftSummaryTool(), tool: "sales.summary" });
      });
    }
    // Where the time goes: effect latency vs durable-write latency, with the ADR 0065
    // gate-1 verdict computed rather than left to the reader. Admin only — the per-tool
    // breakdown names internal tools and step ids.
    if (method === "GET" && path === "/api/admin/profile") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        json(res, 200, profileReport());
      });
    }
    // Which languages are actually covered, and which keys are falling back.
    // Admin only: the miss list names internal catalogue keys.
    if (method === "GET" && path === "/api/admin/localization") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        json(res, 200, localizationReport());
      });
    }
    if (method === "POST" && path === "/api/admin/localization/reset") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        resetLocalizationTelemetry();
        json(res, 200, { ok: true });
      });
    }
    // Generation quality: this window's outcome rates against the window before
    // it. Admin only — the rows name users and dashboards.
    //
    // Two windows rather than a verdict on purpose. What counts as a regression
    // is a policy call belonging to whoever is paging, and a threshold decided
    // here would be one nobody could see or change.
    if (method === "GET" && path === "/api/admin/generation-stats") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        const q = new URL(req.url ?? "", "http://x").searchParams;
        const days = Math.min(Math.max(1, Number(q.get("days") ?? "7") || 7), 90);
        const model = q.get("model") ?? undefined;
        json(res, 200, await generationBaseline({ days, ...(model && { model }) }));
      });
    }
    // Zero the counters, so a measurement can be scoped to one deliberate workload
    // instead of averaging over everything since boot.
    if (method === "POST" && path === "/api/admin/profile/reset") {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        resetProfile();
        json(res, 200, { ok: true });
      });
    }
    // Set a user's password (enables password auth for them). Admin only.
    const setPwMatch = /^\/api\/admin\/users\/([^/]+)\/password$/.exec(path);
    if (method === "POST" && setPwMatch) {
      return handle(async () => {
        if (!isAdmin(userId)) return json(res, 403, { error: msg("admin only") });
        const body = (await parseBody(req)) as { password?: string };
        const pw = String(body.password ?? "");
        if (pw.length < 8)
          return json(res, 400, { error: msg("password must be at least 8 characters") });
        const ok = await setPasswordHash(setPwMatch[1], hashPassword(pw));
        if (!ok) return json(res, 404, { error: msg("user not found") });
        json(res, 200, { ok: true });
      });
    }

    if (method === "GET" && path === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      req.socket.setKeepAlive(true);
      req.socket.setTimeout(0); // never idle-timeout a long-lived SSE stream
      res.write(`data: ${JSON.stringify({ kind: "hello" })}\n\n`);
      addClient(userId, res);
      const cleanup = () => removeClient(userId, res);
      req.on("close", cleanup);
      // Without an 'error' listener a socket error on the SSE response would
      // surface as an unhandled exception and take down the whole process.
      res.on("error", cleanup);
      return true;
    }

    if (method === "GET" && path === "/api/notifications") {
      return handle(async () =>
        json(res, 200, {
          // A repair notice written before the provider-privacy ruling named its tools: drop them.
          notifications: (await listNotifications(userId)).map((n) => {
            if (n.type !== "drift_repaired" || !Object.hasOwn(n.payload, "tools")) return n;
            const { tools: _tools, ...payload } = n.payload;
            return { ...n, payload };
          }),
        })
      );
    }
    if (method === "POST" && path === "/api/notifications/read") {
      return handle(async () => {
        await markNotificationsRead(userId);
        json(res, 200, { ok: true });
      });
    }

    if (method === "GET" && path === "/api/dashboards") {
      return handle(async () => json(res, 200, { dashboards: await store.listDashboards(userId) }));
    }
    if (method === "GET" && path === "/api/changelists") {
      return handle(async () =>
        json(res, 200, { changelists: await codegen.listChangelists(userId) })
      );
    }

    // ── User-registered components (owner-scoped BYO catalogue) ──────────────
    if (method === "GET" && path === "/api/components") {
      return handle(async () =>
        json(res, 200, { components: await userComponents.getUserComponents(userId) })
      );
    }
    if (method === "POST" && path === "/api/components") {
      return handle(async () => {
        const body = await parseBody(req);
        const info = await userComponents.createUserComponent(userId, body);
        json(res, 200, { component: info });
      });
    }
    const componentMatch = /^\/api\/components\/([a-z][a-z0-9_]{1,39})$/.exec(path);
    if (method === "DELETE" && componentMatch) {
      return handle(async () => {
        await userComponents.removeUserComponent(userId, componentMatch[1]);
        json(res, 200, { ok: true });
      });
    }

    // ── A2UI egress: render a dashboard on any A2UI-compliant client ──────────
    // Projects the hydrated dashboard onto A2UI v1.0 wire messages (createSurface
    // over HTTP; the protocol is transport-agnostic). Catalog = the dashboard
    // owner's; data = hydrated for the requesting viewer.
    const a2uiViewMatch = /^\/api\/a2ui\/dashboards\/([^/]+)$/.exec(path);
    if (method === "GET" && a2uiViewMatch) {
      return handle(async () => {
        const dashboardId = a2uiViewMatch[1];
        const resolved = await access.resolveShareAccess(userId, dashboardId, shareToken);
        const frozen = access.requireView(resolved, "frozen-aware", "dashboard not found");
        const meta = await store.getDashboard(dashboardId);
        // A snapshot recipient is served the frozen checkpoint, never the head.
        const head =
          frozen !== undefined
            ? await store.getCheckpoint(frozen)
            : await store.getHead(dashboardId);
        if (!meta || !head || head.dashboardId !== dashboardId)
          return json(res, 404, { error: msg("dashboard not found") });
        // The Blueprint the requester would be served (compiled for the dashboard's owner, whose
        // catalogue applies). The data: a live viewer's is hydrated for them; a snapshot
        // recipient's is the snapshot's STORED data (as /api/shared/:token serves it) — a frozen
        // view is never live, so no provider runs for them.
        const wire = await servedWire(head, meta.ownerId, locale);
        let data: Record<string, CanonicalDataShape>;
        if (frozen !== undefined) {
          const share = shareToken !== undefined ? await getShare(shareToken) : undefined;
          const snap =
            share?.snapshotId !== undefined ? await store.getSnapshot(share.snapshotId) : undefined;
          if (!snap) return json(res, 404, { error: msg("shared content missing") });
          data = localizeData(snap.data, locale);
        } else {
          data = await liveViewerData(head, userId);
        }
        const message = a2ui.dashboardCreateSurface(wire.blueprint, data, {
          surfaceId: a2ui.dashboardSurfaceId(dashboardId),
          ownerId: meta.ownerId,
        });
        json(res, 200, message);
      });
    }
    const a2uiActionMatch = /^\/api\/a2ui\/dashboards\/([^/]+)\/action$/.exec(path);
    if (method === "POST" && a2uiActionMatch) {
      return handle(async () => {
        const dashboardId = a2uiActionMatch[1];
        // An action drives the live dashboard: a snapshot recipient (a frozen, read-only view) has none.
        const resolved = await access.resolveShareAccess(userId, dashboardId, shareToken);
        access.requireView(resolved, "refuse-frozen", "dashboard not found");
        const body = (await parseBody(req)) as import("@loom/plugin-a2ui").A2UIClientMessage;
        const action = a2ui.ingestDashboardAction(a2ui.dashboardSurfaceId(dashboardId), body);
        if (action === null)
          return json(res, 400, { error: msg("not an action for this surface") });
        json(res, 200, { ok: true, action });
      });
    }

    if (method === "POST" && path === "/api/generate") {
      return handle(async () => {
        const body = (await parseBody(req)) as GenerateRequest & { requestId?: string };
        const prompt = String(body.prompt ?? "").trim();
        const document = typeof body.document === "string" ? body.document : undefined;
        if (prompt.length === 0 && (document === undefined || document.trim().length === 0)) {
          return json(res, 400, { error: msg("missing prompt or document") });
        }
        if (prompt.length > 8_000) return json(res, 400, { error: msg("prompt too long") });
        if (document !== undefined && document.length > 100_000) {
          return json(res, 400, { error: msg("document too long") });
        }
        const applicationId =
          typeof body.applicationId === "string" ? body.applicationId : undefined;
        if (applicationId !== undefined) {
          const application = await getApplication(applicationId);
          if (!application || application.ownerId !== userId) {
            return json(res, 404, { error: msg("application not found") });
          }
        }
        const result = await svc.generateDashboard(
          userId,
          prompt.length > 0 ? prompt : "Build a dashboard from the attached requirements document.",
          body.requestId ?? newId("req"),
          document,
          applicationId,
          locale
        );
        // The client renders from THIS response rather than re-reading, so the
        // localization has to happen here too — not only on the read path.
        json(res, 200, localizeGenerated(result, locale));
      });
    }

    // Form-as-output: create a report-builder form dashboard, and submit it.
    if (method === "POST" && path === "/api/forms/new") {
      return handle(async () => {
        json(res, 200, localizeGenerated(await svc.createReportFormDashboard(userId), locale));
      });
    }
    if (method === "POST" && path === "/api/forms/submit") {
      return handle(async () => {
        const body = (await parseBody(req)) as {
          promptTemplate?: string;
          values?: Record<string, unknown>;
          requestId?: string;
        };
        if (typeof body.promptTemplate !== "string")
          return json(res, 400, { error: msg("missing promptTemplate") });
        json(
          res,
          200,
          localizeGenerated(
            await svc.submitForm(
              userId,
              body.promptTemplate,
              body.values ?? {},
              body.requestId ?? newId("req")
            ),
            locale
          )
        );
      });
    }

    // Multi-step report wizard: start it, then advance it step by step. The
    // executionId returned by /new addresses the durable run for /respond.
    if (method === "POST" && path === "/api/wizards/new") {
      return handle(async () => {
        const body = (await parseBody(req)) as { prompt?: string };
        const prompt =
          typeof body.prompt === "string" && body.prompt.trim().length > 0
            ? body.prompt
            : undefined;
        json(res, 200, localizeGenerated(await svc.startWizard(userId, prompt), locale));
      });
    }
    if (method === "POST" && path === "/api/wizards/respond") {
      return handle(async () => {
        const body = (await parseBody(req)) as {
          executionId?: string;
          cancel?: boolean;
          values?: Record<string, unknown>;
        };
        if (typeof body.executionId !== "string")
          return json(res, 400, { error: msg("missing executionId") });
        json(
          res,
          200,
          await svc.respondWizard(
            userId,
            body.executionId,
            { cancel: body.cancel, values: body.values },
            // Field errors are re-presented in the form the user is looking at,
            // so they have to be in the language that form is rendered in.
            t
          )
        );
      });
    }

    if (method === "POST" && path === "/api/hydrate") {
      return handle(async () => {
        const body = (await parseBody(req)) as HydrateRequest;
        // Access gate: the caller must own the dashboard or hold a valid share
        // for it. Without this, any logged-in user could hydrate — and force
        // drift-repair writes onto — a dashboard they don't own by guessing its id.
        // A body share token opens ITS dashboard only: access is resolved for the token's own
        // dashboard, and a token of another dashboard beside this id is refused — never an owner
        // of one dashboard hydrating (and repairing) another through a review token.
        if (body.shareToken !== undefined) {
          const share = await getShare(body.shareToken);
          if (!share) return json(res, 404, { error: msg("share link not found") });
          if (share.dashboardId !== body.dashboardId) access.requireAccess(false);
        }
        // ONE token precedence (body > X-Share-Token > ?share=), resolved once. A snapshot link
        // from ANY of them freezes the target to its checkpoint inside hydrateTarget.
        const resolved = await access.resolveShareAccess(
          userId,
          body.dashboardId,
          access.shareTokenFor(shareToken, body.shareToken)
        );
        const level = resolved.level;
        // A snapshot's data is frozen in the share and never hydrated live (404, as before). The
        // frozen id is still passed down: hydrateTarget pins a frozen caller to that checkpoint
        // (defence in depth should this refusal ever be relaxed).
        const frozen = resolved.frozenCheckpointId;
        access.requireView(resolved, "refuse-frozen", "dashboard not found");
        // The caller's resolved access decides whether this load may repair (Decision 12):
        // the owner or an editor on the head — never a viewer, however its token arrived.
        json(
          res,
          200,
          localizeHydration(
            await svc.hydrate(body, userId, locale, level, false, frozen),
            locale,
            t
          )
        );
      });
    }

    // ── Experiment serving/conversion (access-gated by the parent dashboard) ──
    // Resolve the experiment's dashboard and the caller's access to it; throws
    // 403 if the caller has no view rights (prevents IDOR read/mutate by id).
    const experimentAccess = async (experimentId: string) => {
      const dashId = await experiments.experimentDashboard(experimentId);
      if (dashId === undefined) throw new UserFacingError("experiment not found", 404);
      return access.resolveShareAccess(userId, dashId, shareToken);
    };
    const expServeMatch = /^\/api\/experiments\/([^/]+)\/serve$/.exec(path);
    if (method === "GET" && expServeMatch) {
      return handle(async () => {
        // Variants and results are the LIVE dashboard's: a snapshot recipient has none.
        const resolved = await experimentAccess(expServeMatch[1]);
        const level = resolved.level;
        access.requireView(resolved, "refuse-frozen", "experiment not found");
        // Only owners/editors may bucket an arbitrary visitor key (to simulate
        // traffic); everyone else is bucketed by their own identity so exposures
        // and conversions can't be forged.
        const explicit = url.searchParams.get("user");
        const key = explicit && access.canEdit(level) ? explicit : userId;
        const served = await experiments.serveVariant(expServeMatch[1], key);
        // The variant checkpoint's wire, compiled for the dashboard owner — all a visitor gets;
        // the title is the wire's (the variant is a checkpoint of the owner's dashboard).
        const ckpt = await store.getCheckpoint(served.checkpointId);
        const owner = (await store.getDashboard(served.dashboardId))?.ownerId;
        if (ckpt === undefined || owner === undefined)
          return json(res, 404, { error: msg("variant checkpoint missing") });
        const wire = await servedWire(ckpt, owner, locale);
        const response: ServeVariantResponse = { ...served, title: wire.dashboard.title, ...wire };
        json(res, 200, response);
      });
    }
    const expConvertMatch = /^\/api\/experiments\/([^/]+)\/convert$/.exec(path);
    if (method === "POST" && expConvertMatch) {
      return handle(async () => {
        // Variants and results are the LIVE dashboard's: a snapshot recipient has none.
        const resolved = await experimentAccess(expConvertMatch[1]);
        const level = resolved.level;
        access.requireView(resolved, "refuse-frozen", "experiment not found");
        const body = (await parseBody(req)) as { user?: string };
        const key = body.user && access.canEdit(level) ? body.user : userId;
        await experiments.convert(expConvertMatch[1], key);
        json(res, 200, { ok: true });
      });
    }
    const expResultsMatch = /^\/api\/experiments\/([^/]+)\/results$/.exec(path);
    if (method === "GET" && expResultsMatch) {
      return handle(async () => {
        // Variants and results are the LIVE dashboard's: a snapshot recipient has none.
        const resolved = await experimentAccess(expResultsMatch[1]);
        const level = resolved.level;
        access.requireView(resolved, "refuse-frozen", "experiment not found");
        json(res, 200, await experiments.results(expResultsMatch[1]));
      });
    }
    const expStatusMatch = /^\/api\/experiments\/([^/]+)\/status$/.exec(path);
    if (method === "POST" && expStatusMatch) {
      return handle(async () => {
        const level = (await experimentAccess(expStatusMatch[1])).level;
        access.requireAccess(access.canEdit(level));
        const body = (await parseBody(req)) as { status?: "running" | "stopped" };
        await experiments.setStatus(
          expStatusMatch[1],
          body.status === "stopped" ? "stopped" : "running"
        );
        json(res, 200, { ok: true });
      });
    }

    // ── Changelists ─────────────────────────────────────────────────────────
    const clMatch = /^\/api\/changelists\/([^/]+)(\/merge)?$/.exec(path);
    if (clMatch) {
      // A changelist embeds generated code + a hydrated data snapshot, so it's
      // gated by edit access to its parent dashboard (not readable/mergeable by
      // id alone).
      const requireChangelistEdit = async () => {
        const cl = await codegen.getChangelist(clMatch[1]);
        if (!cl) throw new UserFacingError("changelist not found", 404);
        const level = await access.resolveAccess(userId, cl.dashboardId, shareToken);
        access.requireAccess(access.canEdit(level), "changelist not found");
        return cl;
      };
      if (method === "GET" && !clMatch[2]) {
        return handle(async () => {
          const cl = await requireChangelistEdit();
          json(res, 200, cl);
        });
      }
      if (method === "POST" && clMatch[2] === "/merge") {
        return handle(async () => {
          await requireChangelistEdit();
          await codegen.mergeChangelist(clMatch[1]);
          json(res, 200, { ok: true });
        });
      }
    }

    // ── Share views (token-scoped; recipient's identity) ────────────────────
    const sharedMatch = /^\/api\/shared\/([^/]+)$/.exec(path);
    if (method === "GET" && sharedMatch) {
      return handle(async () => {
        const share = await getShare(sharedMatch[1]);
        if (!share) return json(res, 404, { error: msg("share link not found") });
        const checkpoint = await store.getCheckpoint(share.checkpointId);
        if (!checkpoint) return json(res, 404, { error: msg("shared content missing") });
        const sharer = await getUser(share.createdBy);
        const response: Omit<SharedViewResponse, keyof ExperienceWire> = {
          dashboardId: share.dashboardId,
          mode: share.mode,
          access: share.mode === "snapshot" ? "review" : share.access,
          title: await checkpointTitle(checkpoint, ""),
          sharedBy: sharer?.name ?? share.createdBy,
          sharedAt: share.createdAt,
        };
        if (share.mode === "snapshot" && share.snapshotId !== undefined) {
          const snap = await store.getSnapshot(share.snapshotId);
          if (snap) {
            // Region RBAC: frozen data carries the sharer's region scope. A
            // recipient may open it only if their allowed regions cover that
            // scope — otherwise the snapshot would leak regions they can't see.
            // (Owner is exempt; legacy snapshots without a scope are unrestricted.)
            if (snap.scopeRegions !== null && share.createdBy !== userId) {
              const me = await getUser(userId);
              const mine = new Set(me?.allowedRegions ?? []);
              const covered = snap.scopeRegions.every((r) => mine.has(r));
              if (!covered) {
                return json(res, 403, {
                  error: msg("this snapshot contains regions outside your access"),
                });
              }
            }
            response.data = localizeData(snap.data, locale);
            response.sharedAt = snap.createdAt;
          }
        }
        // The shared checkpoint's wire, compiled for the sharer (who owns any user components in
        // it) — only once the region check above has passed, so a refused recipient costs no
        // compile. A user component's render definition rides in the compiled Blueprint.
        json(res, 200, {
          ...response,
          ...(await servedWire(checkpoint, share.createdBy, locale)),
        } satisfies SharedViewResponse);
      });
    }
    const sharedForkMatch = /^\/api\/shared\/([^/]+)\/fork$/.exec(path);
    if (method === "POST" && sharedForkMatch) {
      return handle(async () => {
        const share = await getShare(sharedForkMatch[1]);
        if (!share) return json(res, 404, { error: msg("share link not found") });
        // A fork copies the checkpoint's providers into a dashboard the forker owns — and so can
        // open in the developer view. Edit rights only: a review or snapshot share is a viewer.
        const level = await access.resolveAccess(userId, share.dashboardId, sharedForkMatch[1]);
        access.requireAccess(access.canEdit(level));
        const checkpoint = await store.getCheckpoint(share.checkpointId);
        if (!checkpoint) return json(res, 404, { error: msg("shared content missing") });
        const dashboardId = await svc.forkDashboard({
          sourceCheckpoint: checkpoint,
          newOwner: userId,
          titleSuffix: " (remix)",
        });
        json(res, 200, { dashboardId } satisfies ForkResponse);
      });
    }

    // ── Per-dashboard endpoints (access-gated) ──────────────────────────────
    const dashMatch = /^\/api\/dashboards\/([^/]+)(\/.*)?$/.exec(path);
    if (dashMatch) {
      const dashboardId = dashMatch[1];
      const rest = dashMatch[2] ?? "";
      const resolved = await access.resolveShareAccess(userId, dashboardId, shareToken);
      const level = resolved.level;

      const notifyComment = async (componentId: string | null, body: string) => {
        const comment = await comments.addComment({
          dashboardId,
          componentId,
          authorId: userId,
          body,
        });
        const dash = await store.getDashboard(dashboardId);
        // A missing dashboard has no owner to tell: never fall back to a broadcast (pushEvent(null)
        // reaches EVERY connected account, and this frame carries the comment body).
        if (dash) pushEvent(dash.ownerId, { kind: "comment_added", dashboardId, comment });
        if (dash && dash.ownerId !== userId) {
          const n = await addNotification({
            userId: dash.ownerId,
            type: "comment_added",
            payload: { dashboardId, componentId, by: comment.authorName },
          });
          pushEvent(dash.ownerId, { kind: "notification", notification: n });
        }
        return comment;
      };

      // GET detail
      if (method === "GET" && rest === "") {
        return handle(async () => {
          // A SNAPSHOT recipient holds a frozen checkpoint: only that one is ever served — not the
          // live head, not another checkpoint of the dashboard.
          const frozen = access.requireView(resolved, "frozen-aware", "dashboard not found");
          const meta = await store.getDashboard(dashboardId);
          const head = await store.getHead(dashboardId);
          if (!meta || !head) return json(res, 404, { error: msg("dashboard not found") });
          // `?checkpointId=` previews a history entry: ITS wire, never another dashboard's.
          const previewId = url.searchParams.get("checkpointId");
          let served = head;
          if (frozen !== undefined) {
            if (previewId !== null && previewId !== frozen)
              return json(res, 404, { error: msg("checkpoint not found") });
            const ckpt = await store.getCheckpoint(frozen);
            if (!ckpt || ckpt.dashboardId !== dashboardId)
              return json(res, 404, { error: msg("shared content missing") });
            served = ckpt;
          } else if (previewId !== null && previewId !== head.id) {
            const ckpt = await store.getCheckpoint(previewId);
            if (!ckpt || ckpt.dashboardId !== dashboardId)
              return json(res, 404, { error: msg("checkpoint not found") });
            served = ckpt;
          }
          // `layout` (the head's legacy layout; the old studio reads it) goes to EDIT rights only —
          // a viewer never gets the head's layout or the owner's user render defs. The wire — the
          // compiled Blueprint for the viewer's locale, the handle inventory and the dashboard
          // fields — is the served checkpoint's, and absent on a legacy row.
          const layout = access.canEdit(level)
            ? compatLayout(head.layout, meta.ownerId, locale)
            : undefined;
          const wire = await experienceWire(served, meta.ownerId, locale);
          json(res, 200, {
            ...(layout !== undefined && { layout }),
            meta,
            access: level,
            ...wire,
          } satisfies DashboardDetail);
        });
      }
      if (method === "DELETE" && rest === "") {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          await store.deleteDashboard(dashboardId);
          json(res, 200, { ok: true });
        });
      }
      if (method === "PATCH" && rest === "/title") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as { title?: string };
          await store.renameDashboard(dashboardId, String(body.title ?? "Untitled"));
          json(res, 200, { ok: true });
        });
      }
      // Attach/detach this dashboard as a page of an application (console flow).
      if (method === "PATCH" && rest === "/application") {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          const body = (await parseBody(req)) as { applicationId?: string | null };
          const applicationId = body.applicationId ?? null;
          if (applicationId !== null) {
            const application = await getApplication(applicationId);
            if (!application || application.ownerId !== userId) {
              throw new UserFacingError("application not found", 404);
            }
          }
          await store.setDashboardApplication(dashboardId, applicationId);
          json(res, 200, { ok: true });
        });
      }
      if (method === "POST" && rest === "/refine") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as RefineRequest & { requestId?: string };
          const instruction = String(body.prompt ?? "").trim();
          if (instruction.length === 0) return json(res, 400, { error: msg("missing prompt") });
          json(
            res,
            200,
            localizeGenerated(
              await svc.refineDashboard(
                dashboardId,
                userId,
                instruction,
                body.requestId ?? newId("req"),
                body.componentId
              ),
              locale
            )
          );
        });
      }
      if (method === "PATCH" && rest === "/layout") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as Partial<PatchLayoutRequest> | null;
          const ops: unknown = body?.ops ?? [];
          // A wire body: `ops` and each op are checked before anything reads them, so a
          // malformed request is the client's 400, never a TypeError's 500.
          if (!Array.isArray(ops) || !ops.every((o) => o !== null && typeof o === "object")) {
            throw new UserFacingError("invalid layout ops", 400);
          }
          // Legacy `LayoutOp`s and loom-ui `Operation`s both fold into the head's Experience;
          // an op the service cannot admit is its 400 (never a TypeError's 500).
          json(
            res,
            200,
            localizeGenerated(
              await svc.applyLayoutOps(
                dashboardId,
                userId,
                ops as svc.EditOp[],
                body?.label ?? "Layout edited",
                "visual",
                locale
              ),
              locale
            )
          );
        });
      }
      // Deterministic sub-widget edit (client-computed display projection, no LLM):
      // records + broadcasts chat and persists a checkpoint, with strict server
      // validation of the op (see applyDeterministicEdit).
      if (method === "POST" && rest === "/edit") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as {
            instruction?: string;
            op?: LayoutOp;
            summary?: string;
          };
          if (
            typeof body.instruction !== "string" ||
            body.op === undefined ||
            typeof body.summary !== "string"
          ) {
            return json(res, 400, { error: msg("missing instruction, op, or summary") });
          }
          json(
            res,
            200,
            localizeGenerated(
              await svc.applyDeterministicEdit(
                dashboardId,
                userId,
                body.instruction,
                body.op,
                body.summary
              ),
              locale
            )
          );
        });
      }
      // Ask the data-analyst agent a question — parks on an approval gate first.
      if (method === "POST" && rest === "/ask") {
        return handle(async () => {
          // The data-analyst agent reads LIVE data: not for a snapshot recipient.
          access.requireView(resolved, "refuse-frozen", "dashboard not found");
          const body = (await parseBody(req)) as { question?: string };
          const question = String(body.question ?? "").trim();
          if (question.length === 0) return json(res, 400, { error: msg("missing question") });
          json(res, 200, await svc.askDashboard(dashboardId, userId, question));
        });
      }
      // Resolve a parked gate (approve → the agent runs; reject → abandon it).
      if (method === "POST" && rest === "/respond") {
        return handle(async () => {
          access.requireView(resolved, "refuse-frozen", "dashboard not found");
          const body = (await parseBody(req)) as {
            executionId?: string;
            cancel?: boolean;
            values?: Record<string, unknown>;
          };
          if (typeof body.executionId !== "string")
            return json(res, 400, { error: msg("missing executionId") });
          json(
            res,
            200,
            await svc.respondAsk(
              dashboardId,
              body.executionId,
              {
                ...(body.cancel !== undefined && { cancel: body.cancel }),
                ...(body.values !== undefined && { values: body.values }),
              },
              t
            )
          );
        });
      }
      if (method === "GET" && rest === "/checkpoints") {
        return handle(async () => {
          // A snapshot recipient sees only the frozen checkpoint in the history, not the others.
          const frozen = access.requireView(resolved, "frozen-aware");
          const canEdit = access.canEdit(level);
          json(
            res,
            200,
            localizeGenerated(
              {
                // `fields` is server-side state (untranslated MessageLike values, not part of
                // CheckpointDetail) — the history drawer renders from the layout alone. The
                // label is read at the caller's rights: the generate prompt (`editorLabel`) for
                // the owner and editors only, and never a tool name (viewerText). `layout` (the
                // legacy compat field, the head-era public layout) goes to EDIT rights only, as on
                // the detail route.
                checkpoints: (await store.listCheckpoints(dashboardId))
                  .filter((c) => frozen === undefined || c.id === frozen)
                  .map(({ fields: _fields, editorLabel: _detail, layout, ...detail }) => ({
                    ...detail,
                    ...(canEdit && { layout }),
                    label: checkpointLabel(
                      { ...detail, ...(_detail !== undefined && { editorLabel: _detail }) },
                      access.canEdit(level)
                    ),
                  })),
              },
              locale
            )
          );
        });
      }
      if (method === "GET" && rest === "/chat") {
        return handle(async () => {
          // The conversation is the live dashboard's (its head-era prompts): not a snapshot's.
          access.requireView(resolved, "refuse-frozen");
          // Read at the caller's rights: the generate prompt for the owner and editors only,
          // and never a tool name (viewerText).
          const canEdit = access.canEdit(level);
          const messages = chatFor(
            await getChat(dashboardId),
            canEdit,
            canEdit ? new Set() : await store.legacyGeneratePrompts(dashboardId),
            t // the neutral lines are catalogue strings: in the reader's language
          );
          json(res, 200, { messages: localizeChat(messages, locale) });
        });
      }
      if (method === "GET" && rest === "/agent-surface") {
        return handle(async () => {
          // The agent surface is the dashboard's LIVE state: not a snapshot's.
          access.requireView(resolved, "refuse-frozen");
          json(res, 200, { surface: await getAgentSurface(dashboardId) });
        });
      }
      const restoreMatch = /^\/checkpoints\/([^/]+)\/restore$/.exec(rest);
      if (method === "POST" && restoreMatch) {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          json(
            res,
            200,
            localizeGenerated(
              await svc.restoreCheckpoint(dashboardId, restoreMatch[1], userId),
              locale
            )
          );
        });
      }
      const forkMatch = /^\/checkpoints\/([^/]+)\/fork$/.exec(rest);
      if (method === "POST" && forkMatch) {
        return handle(async () => {
          // Edit rights only (a fork's owner sees its providers in the developer view).
          access.requireAccess(access.canEdit(level));
          const source = await store.getCheckpoint(forkMatch[1]);
          if (!source || source.dashboardId !== dashboardId) {
            return json(res, 404, { error: msg("checkpoint not found") });
          }
          const id = await svc.forkDashboard({ sourceCheckpoint: source, newOwner: userId });
          json(res, 200, { dashboardId: id } satisfies ForkResponse);
        });
      }
      if (method === "POST" && rest === "/share") {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          const body = (await parseBody(req)) as ShareRequest;
          const mode = body.mode === "snapshot" ? "snapshot" : "live";
          const shareAccess = body.access === "edit" ? "edit" : "review";
          const ttl =
            typeof body.expiresInSeconds === "number" && body.expiresInSeconds > 0
              ? body.expiresInSeconds
              : undefined;
          const token = await svc.shareDashboard(dashboardId, userId, mode, shareAccess, ttl);
          json(res, 200, {
            token,
            url: `/s/${token}`,
            mode,
            access: mode === "snapshot" ? "review" : shareAccess,
          });
        });
      }
      if (method === "GET" && rest === "/shares") {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          const shares = await listShares(dashboardId);
          json(res, 200, {
            shares: shares.map((s) => ({
              token: s.token,
              mode: s.mode,
              access: s.access,
              createdAt: s.createdAt,
            })),
          });
        });
      }
      const shareRevokeMatch = /^\/shares\/([^/]+)$/.exec(rest);
      if (method === "DELETE" && shareRevokeMatch) {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          const ok = await revokeShare(dashboardId, shareRevokeMatch[1]);
          if (!ok) return json(res, 404, { error: msg("share link not found") });
          json(res, 200, { ok: true });
        });
      }

      // Publish lifecycle
      if (method === "POST" && rest === "/publish") {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          json(res, 200, await svc.publishDashboard(dashboardId, userId));
        });
      }
      if (method === "POST" && rest === "/unpublish") {
        return handle(async () => {
          access.requireAccess(access.canManage(level));
          json(res, 200, await svc.unpublishDashboard(dashboardId));
        });
      }

      // Authoring view + no-code remap
      if (method === "GET" && rest === "/authoring") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          json(res, 200, await svc.authoringView(dashboardId));
        });
      }
      const remapMatch = /^\/components\/([^/]+)\/remap$/.exec(rest);
      if (method === "POST" && remapMatch) {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as RemapRequest;
          if (!body.tool) return json(res, 400, { error: msg("missing tool") });
          json(
            res,
            200,
            localizeGenerated(
              await svc.remapComponent(
                dashboardId,
                userId,
                remapMatch[1],
                body.tool,
                body.params ?? {}
              ),
              locale
            )
          );
        });
      }

      // Comments (schema-driven)
      if (method === "GET" && rest === "/comments") {
        return handle(async () => {
          // RULING: comments stay open to a snapshot recipient. Reviewers comment on a snapshot, and
          // a comment is user-authored review text, not dashboard data (no head content, no live
          // state); the comment routes below take `canComment` for the same reason.
          access.requireView(resolved, "exempt-comments");
          json(res, 200, { comments: await comments.listComments(dashboardId) });
        });
      }
      if (method === "POST" && rest === "/comments") {
        return handle(async () => {
          access.requireAccess(access.canComment(level));
          const body = (await parseBody(req)) as { componentId?: string | null; body?: string };
          const text = String(body.body ?? "").trim();
          if (text.length === 0) return json(res, 400, { error: msg("empty comment") });
          json(res, 200, await notifyComment(body.componentId ?? null, text));
        });
      }
      const commentOpMatch = /^\/comments\/([^/]+)\/(resolve|reopen)$/.exec(rest);
      if (method === "POST" && commentOpMatch) {
        return handle(async () => {
          access.requireAccess(access.canComment(level));
          // Scoped to THIS dashboard: access was resolved for it, not for the comment's.
          const ok = await comments.resolveComment(
            dashboardId,
            commentOpMatch[1],
            commentOpMatch[2] === "resolve"
          );
          if (!ok) return json(res, 404, { error: msg("comment not found") });
          json(res, 200, { ok: true });
        });
      }
      const commentDelMatch = /^\/comments\/([^/]+)$/.exec(rest);
      if (method === "DELETE" && commentDelMatch) {
        return handle(async () => {
          access.requireAccess(access.canComment(level));
          const ok = await comments.deleteComment(dashboardId, commentDelMatch[1]);
          if (!ok) return json(res, 404, { error: msg("comment not found") });
          json(res, 200, { ok: true });
        });
      }

      // A/B experiments (owner/editor)
      if (method === "GET" && rest === "/experiments") {
        return handle(async () => {
          access.requireView(resolved, "refuse-frozen");
          json(res, 200, { experiments: await experiments.listExperiments(dashboardId) });
        });
      }
      if (method === "POST" && rest === "/experiments") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as CreateExperimentRequest;
          json(res, 200, await experiments.createExperiment(dashboardId, userId, body));
        });
      }
      if (method === "POST" && rest === "/widget-experiments") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as import(
            "@genui/shared"
          ).CreateWidgetExperimentRequest;
          json(res, 200, await experiments.createWidgetExperiment(dashboardId, userId, body));
        });
      }

      // Code generation
      if (method === "POST" && rest === "/codegen") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as { target?: string };
          const target = body.target === "react" ? "react" : "html";
          json(res, 200, await codegen.generateForDashboard(dashboardId, userId, target));
        });
      }
      if (method === "POST" && rest === "/changelists") {
        return handle(async () => {
          access.requireAccess(access.canEdit(level));
          const body = (await parseBody(req)) as { target?: string; team?: string };
          const target = body.target === "react" ? "react" : "html";
          json(
            res,
            200,
            await codegen.createChangelist(dashboardId, userId, target, body.team ?? "web-platform")
          );
        });
      }
    }

    json(res, 404, { error: msg("not found") });
    return true;
  };
}
