import { UserFacingError } from "../errors";
import * as dashboardService from "../services/dashboards";
import * as publishService from "../services/publish";
import { getLinkByBlueprint, getLinkByToken } from "../store/authoringPublic";
import { listLineages } from "../store/blueprints";
import * as store from "../store/dashboards";
import { getProduction } from "../store/governance";
import { getPublishedLink, getPublishedLinkByDashboard } from "../store/published-links";
import {
  type DashboardPayload,
  widgetsFromBlueprintLayout,
  widgetsFromPublicLayout,
} from "./payload";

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

/** Resolve a public token to the render payload, or 404 if it grants nothing. */
export async function resolveDashboardPayload(token: string): Promise<DashboardPayload> {
  const studio = await getPublishedLink(token);
  if (studio !== undefined) return studioPayload(token, studio.dashboardId, studio.publisherId);

  const authoring = await getLinkByToken(token);
  if (authoring !== undefined) return authoringPayload(token);

  throw new UserFacingError("no published dashboard for that token", 404);
}

async function studioPayload(
  token: string,
  dashboardId: string,
  publisherId: string
): Promise<DashboardPayload> {
  const dashboard = await store.getDashboard(dashboardId);
  const checkpoint =
    dashboard?.publishedCheckpointId !== undefined
      ? await store.getCheckpoint(dashboard.publishedCheckpointId)
      : undefined;
  if (checkpoint === undefined)
    throw new UserFacingError("no published dashboard for that token", 404);

  // Hydrate the PUBLISHED checkpoint under the publisher — the public-page rule.
  const data = await dashboardService.hydrateAll(checkpoint, publisherId);
  return {
    kind: "genui.dashboard",
    token,
    source: "studio",
    title: checkpoint.layout.title,
    version: checkpoint.id,
    widgets: widgetsFromPublicLayout(checkpoint.layout, data),
    fetchedAt: new Date().toISOString(),
  };
}

async function authoringPayload(token: string): Promise<DashboardPayload> {
  // publicPayload owns the authoring rules (production pointer, publisher-scoped
  // hydration, no provider leak); reuse it rather than re-deriving them here.
  const page = await publishService.publicPayload(token);
  return {
    kind: "genui.dashboard",
    token,
    source: "authoring",
    title: page.title,
    version: page.versionHash,
    widgets: widgetsFromBlueprintLayout(page.layout, page.data),
    fetchedAt: new Date().toISOString(),
  };
}

/**
 * The published dashboards a principal owns, across both workflows. Scoped to
 * the owner rather than "every public link": a token is unguessable precisely so
 * that holding one is the grant, and enumerating other people's would hand out
 * grants nobody issued.
 */
export async function listPublishedDashboards(ownerId: string): Promise<DashboardListing[]> {
  const [dashboards, lineages] = await Promise.all([
    store.listDashboards(ownerId),
    listLineages(ownerId),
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
      getProduction(lineage.id),
    ]);
    if (link === undefined || production === undefined) continue; // draft, or never published
    listings.push({ token: link.token, title: lineage.title, source: "authoring" });
  }

  return listings;
}
