import { UserFacingError } from "../errors";
import { serverI18n } from "../i18n";
import * as dashboardService from "../services/dashboards";
import { servedWire } from "../services/experience";
import { authoritativeProduction } from "../services/governance";
import * as publishService from "../services/publish";
import { localizeData } from "../services/translate";
import { getLinkByBlueprint, getLinkByToken } from "../store/authoringPublic";
import { authoringReady } from "../store/authoringVersions";
import { listLineages } from "../store/blueprintLineage";
import * as store from "../store/dashboards";
import { getPublishedLink, getPublishedLinkByDashboard } from "../store/published-links";
import { type DashboardPayload, type DashboardStrings, widgetsFromBlueprint } from "./payload";

// ── Resolving a public token to a render payload ─────────────────────────────
//
// The MCP surface serves exactly what a login-free public page serves, through
// the same two token namespaces:
//
//   • `app.published_links`        — a studio dashboard's PUBLISHED checkpoint
//   • `app.authoring_public_links` — an authoring lineage's PRODUCTION version
//
// Publishing is the access decision, and it was already made: an unguessable
// token is the grant, and data hydrates under the PUBLISHER's principal, never
// the caller's. That keeps one rule for "what may leave genUI" rather than a
// second, MCP-shaped one that could drift from it.

/** A published dashboard as offered to the model for opening. */
export interface DashboardListing {
  token: string;
  title: string;
  source: "studio" | "authoring";
  updatedAt?: string;
}

/**
 * The template's chrome text, translated here rather than substituted into the
 * template's markup — the `ui://` body is content-pinned, so one reviewed template
 * has to serve every language. See DashboardStrings.
 */
function chromeStrings(locale: string, widgetCount: number, fetchedAt: string): DashboardStrings {
  const t = serverI18n.forLocale(locale);
  const when = new Date(fetchedAt);
  const count = t("{count, plural, one {# widget} other {# widgets}}", { count: widgetCount });
  return {
    refresh: t("Refresh"),
    untitled: t("genUI dashboard"),
    empty: t("This dashboard has no widgets."),
    refreshFailed: t("Could not refresh — the dashboard's data source did not respond."),
    meta:
      widgetCount === 0
        ? ""
        : Number.isNaN(when.getTime())
          ? count
          : t("{count} · live data {when, time, short}", { count, when }),
  };
}

/**
 * The locale MCP-embedded dashboards render in.
 *
 * An MCP tool call carries no Accept-Language and no viewer identity we could read
 * one from, so this is a deployment setting rather than a per-caller negotiation.
 */
function mcpLocale(): string {
  return serverI18n.resolve(process.env.GENUI_MCP_LOCALE ? [process.env.GENUI_MCP_LOCALE] : []);
}

/**
 * Resolve a public token to the render payload, or 404 if it grants nothing.
 *
 * `locale` lets a caller that knows its own audience override the MCP default —
 * the Slack bot speaks its workspace's language, not the MCP surface's.
 */
export async function resolveDashboardPayload(
  token: string,
  locale?: string
): Promise<DashboardPayload> {
  const target = locale ?? mcpLocale();
  const studio = await getPublishedLink(token);
  if (studio !== undefined)
    return studioPayload(token, studio.dashboardId, studio.publisherId, target);

  const authoring = await getLinkByToken(token);
  if (authoring !== undefined) return authoringPayload(token, target);

  throw new UserFacingError("no published dashboard for that token", 404);
}

async function studioPayload(
  token: string,
  dashboardId: string,
  publisherId: string,
  locale: string
): Promise<DashboardPayload> {
  const dashboard = await store.getDashboard(dashboardId);
  const checkpoint =
    dashboard?.publishedCheckpointId !== undefined
      ? await store.getCheckpoint(dashboard.publishedCheckpointId)
      : undefined;
  if (checkpoint === undefined)
    throw new UserFacingError("no published dashboard for that token", 404);

  // The published checkpoint's Blueprint, compiled for the PUBLISHER in the payload's locale — the
  // very wire a login-free public page serves (`servedWire`), so an MCP App shows exactly what the
  // public page shows and no more (no provider, tool or script is in a Blueprint).
  const wire = await servedWire(checkpoint, publisherId, locale);
  // Hydrate the PUBLISHED checkpoint under the publisher — the public-page rule.
  const data = await dashboardService.hydrateAll(checkpoint, publisherId);
  const fetchedAt = new Date().toISOString();
  // Localize the hydrated data before projecting it into widgets: the projection reads measure
  // names out of it. The Blueprint's own text is already in `locale` (compile-time labels).
  const widgets = widgetsFromBlueprint(wire.blueprint, localizeData(data, locale));
  return {
    kind: "genui.dashboard",
    token,
    source: "studio",
    title: wire.dashboard.title,
    version: checkpoint.id,
    widgets,
    fetchedAt,
    locale,
    strings: chromeStrings(locale, widgets.length, fetchedAt),
  };
}

async function authoringPayload(token: string, locale: string): Promise<DashboardPayload> {
  // publicPayload owns the authoring rules (production pointer, publisher-scoped
  // hydration, no provider leak); reuse it rather than re-deriving them here.
  // publicPayload already projects into the locale, so nothing here re-translates.
  const page = await publishService.publicPayload(token, locale);
  const fetchedAt = new Date().toISOString();
  const widgets = widgetsFromBlueprint(page.blueprint, page.data);
  return {
    kind: "genui.dashboard",
    token,
    source: "authoring",
    title: page.title,
    version: page.versionHash,
    widgets,
    fetchedAt,
    locale,
    strings: chromeStrings(locale, widgets.length, fetchedAt),
  };
}

export interface DashboardListResult {
  dashboards: DashboardListing[];
  /**
   * Present when the authoring store is not served yet (migrate-before-serve): the authoring
   * entries are OMITTED, and this says so, so a short list never reads as "you have none".
   * Studio dashboards are unaffected by the quarantine and are always listed.
   */
  degraded?: "authoring-unavailable";
}

/**
 * The published dashboards a principal owns, across both workflows. Scoped to
 * the owner rather than "every public link": a token is unguessable precisely so
 * that holding one is the grant, and enumerating other people's would hand out
 * grants nobody issued.
 */
export async function listPublishedDashboards(ownerId: string): Promise<DashboardListResult> {
  const ready = await authoringReady();
  const [dashboards, lineages] = await Promise.all([
    store.listDashboards(ownerId),
    ready ? listLineages(ownerId) : Promise.resolve([]),
  ]);

  const listings: DashboardListing[] = [];

  for (const dashboard of dashboards) {
    if (!dashboard.published) continue;
    const link = await getPublishedLinkByDashboard(dashboard.id);
    if (link === undefined) continue;
    listings.push({
      token: link.token,
      title: dashboard.title,
      source: "studio",
      updatedAt: dashboard.updatedAt,
    });
  }

  for (const lineage of lineages) {
    const [link, production] = await Promise.all([
      getLinkByBlueprint(lineage.id),
      authoritativeProduction(lineage.id),
    ]);
    if (link === undefined || production === undefined) continue; // draft, or never published
    listings.push({ token: link.token, title: lineage.title, source: "authoring" });
  }

  return ready
    ? { dashboards: listings }
    : { dashboards: listings, degraded: "authoring-unavailable" };
}
