// apps/server/app/authoring/catalog.ts
import { type SemanticCatalog, defineSemanticCatalog } from "@loomwork/ui-core";
import { catalogFor } from "../experience/catalog";

/**
 * The authoring catalogue: genUI's widget registry as a loom-ui `SemanticCatalog`, with every
 * entry's binding `"optional"`. An authoring DRAFT is legitimately unbound (ingest emits unbound
 * widgets; data wiring is a later step), whereas the dashboard catalogue marks every data widget
 * `"required"` (`missing-binding` would otherwise be an ERROR on every draft). Presubmit keeps its
 * own binding-completeness WARN (`checkBindingCompleteness`); loom-ui's `missing-binding` is not
 * used for authoring.
 *
 * Everything else is the dashboard catalogue's: the same props allow-list per type (so a prop
 * outside it is `undeclared-prop` at convert time), the same `textProps`, the same surfaces.
 * `title` is not in any entry's props: an authoring `props.title` is the node's LABEL, not a prop.
 * A NEW object per call (the owner's own components are included).
 */
export function authoringCatalogFor(ownerId: string | undefined): SemanticCatalog {
  const base = catalogFor(ownerId);
  return defineSemanticCatalog({
    ...base,
    id: ownerId === undefined ? "genui.authoring.v1" : `genui.authoring.v1/${ownerId}`,
    entries: base.entries.map((e) => ({ ...e, binding: "optional" as const })),
  });
}
