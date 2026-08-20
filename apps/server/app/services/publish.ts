import type { CanonicalDataShape, LayoutNode } from "@genui/shared";
import { UserFacingError } from "../errors";
import { createOrGetLink, getLinkByToken } from "../store/authoringPublic";
import { getLineage, getVersion } from "../store/blueprints";
import { getProduction } from "../store/governance";
import { hydrateBlueprint } from "./hydrate";
import { localizeBlueprintLayout, localizeData, localizeText } from "./translate";

// ── Publish: a login-free public link to a blueprint's PRODUCTION version ─────
// The token resolves to whatever the production pointer currently points at, and
// the page is rendered from a payload that carries ONLY the public layout (widgets
// keep opaque handles) plus data hydrated under the PUBLISHER's principal — the
// private ProviderSpec (tool names, args, DAG) never crosses the boundary (§9).

/** Publish a blueprint's production version — mint (or return) its public token.
 * Requires the blueprint to be in production (promoted). */
export async function publishBlueprint(input: {
  blueprintId: string;
  publisherId: string;
}): Promise<{ token: string }> {
  const production = await getProduction(input.blueprintId);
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
  layout: LayoutNode;
  data: Record<string, CanonicalDataShape>;
}

/** The public render payload for a token: the current production version's layout
 * plus live data. Login-free — the unguessable token is the access grant. */
export async function publicPayload(token: string, locale = "en"): Promise<PublicPayload> {
  const link = await getLinkByToken(token);
  if (!link) throw new UserFacingError("page not found", 404);
  const production = await getProduction(link.blueprintId);
  if (!production) throw new UserFacingError("page not found", 404);
  const [lineage, version] = await Promise.all([
    getLineage(link.blueprintId),
    getVersion(production.versionHash),
  ]);
  if (!lineage || !version) throw new UserFacingError("page not found", 404);
  // Hydrate under the PUBLISHER (like the studio's published pages) — publishing
  // is an explicit "expose this data slice" act, not an anonymous-viewer query.
  const hydrated = await hydrateBlueprint({
    versionHash: production.versionHash,
    principal: link.publisherId,
  });
  // The stored version is untouched: this projects it on the way out, so
  // `versionHash` still addresses the same bytes whatever language it is read in.
  return {
    title: await localizeText(lineage.title, locale),
    versionHash: production.versionHash,
    layout: await localizeBlueprintLayout(version.layout, locale),
    data: await localizeData(hydrated.data, locale),
  };
}
