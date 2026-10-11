import type { CanonicalDataShape } from "@genui/shared";
import type { HandleInventory } from "@loom-ui/hydration";
import type { Blueprint } from "@loom/blueprint-runtime";
import { UserFacingError } from "../errors";
import { flattenWidgets, handleOf } from "../experience/blueprintWidgets";
import { createOrGetLink, getLinkByToken } from "../store/authoringPublic";
import { assertAuthoringReady, getAuthoringVersion } from "../store/authoringVersions";
import { getLineage } from "../store/blueprintLineage";
import { authoringWire } from "./experience";
import { authoritativeProduction } from "./governance";
import { hydrateBlueprint } from "./hydrate";
import { localizeData } from "./translate";

// ── Publish: a login-free public link to a blueprint's PRODUCTION version ─────
// The token resolves to whatever the production pointer currently points at, and
// the page is rendered from a payload that carries ONLY the compiled Blueprint (a
// node names a handle, never a provider) plus the public handle inventory and data
// hydrated under the PUBLISHER's principal — the private ProviderSpec (tool names,
// args, DAG, scripts) never crosses the boundary (§9). Slice 6.2 / A4b: the stored
// version is an Experience; the page is its compile, like a published dashboard's.

/** Publish a blueprint's production version — mint (or return) its public token.
 * Requires the blueprint to be in production (promoted, on an approval that still stands). */
export async function publishBlueprint(input: {
  blueprintId: string;
  publisherId: string;
}): Promise<{ token: string }> {
  const production = await authoritativeProduction(input.blueprintId);
  if (!production)
    throw new UserFacingError(
      "promote this blueprint to production before publishing a public link",
      422
    );
  const link = await createOrGetLink(input.blueprintId, input.publisherId);
  return { token: link.token };
}

export interface PublicPayload {
  title: string;
  versionHash: string;
  /** The production Experience compiled for an anonymous visitor in their language. */
  blueprint: Blueprint;
  /** handle -> keyed revision: how the client asks for a handle by name. */
  inventory: HandleInventory;
  data: Record<string, CanonicalDataShape>;
}

/** The public render payload for a token: the current production version, compiled, plus live
 * data. Login-free — the unguessable token is the access grant. A pointer resting on an approval
 * that no longer stands (superseded by a migration) serves nothing: 404, like an unpublished page. */
export async function publicPayload(token: string, locale = "en"): Promise<PublicPayload> {
  // THE BOOT GUARD lives here, not at each caller: the router, the MCP surface and the Slack bot
  // all reach a page through this function, so none can serve a half-migrated store (503).
  await assertAuthoringReady();
  const link = await getLinkByToken(token);
  if (!link) throw new UserFacingError("page not found", 404);
  const production = await authoritativeProduction(link.blueprintId);
  if (!production) throw new UserFacingError("page not found", 404);
  const [lineage, version] = await Promise.all([
    getLineage(link.blueprintId),
    getAuthoringVersion(production.versionHash),
  ]);
  if (!lineage || !version) throw new UserFacingError("page not found", 404);
  const wire = authoringWire(version, lineage.ownerId, locale, lineage.title);
  // Hydrate under the PUBLISHER (like the studio's published pages) — publishing
  // is an explicit "expose this data slice" act, not an anonymous-viewer query. Only the handles
  // the compiled page still binds: a node the compile redacted serves no data.
  const handles = flattenWidgets(wire.blueprint).flatMap(({ widget }) => {
    const h = handleOf(widget);
    return h === undefined ? [] : [h];
  });
  const hydrated = await hydrateBlueprint({
    versionHash: production.versionHash,
    principal: link.publisherId,
    handles,
  });
  // The stored version is untouched: this projects it on the way out, so
  // `versionHash` still addresses the same bytes whatever language it is read in.
  return {
    title: wire.title,
    versionHash: production.versionHash,
    blueprint: wire.blueprint,
    inventory: wire.inventory,
    data: localizeData(hydrated.data, locale),
  };
}
