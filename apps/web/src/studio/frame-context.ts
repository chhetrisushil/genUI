import type {
  AuthoringBinding,
  FilterCatalogue,
  FilterSpec,
  HydrationPriority,
  ToolCatalogEntry,
} from "@genui/shared";

/**
 * What the page knows and every frame reads on render. A LIVE object: the page mutates it and asks
 * the canvas to refresh, so one registry serves every revision of the Blueprint.
 */
export interface FrameContext {
  editMode: boolean;
  commentsMode: boolean;
  selected: string | null;
  commentCounts: Map<string, number>;
  /** node id → the widget's OWN filters (dimensions no sibling accepts); empty for a frozen snapshot. */
  filters: Map<string, FilterSpec[]>;
  /** Owner and editors (`/authoring`, user ruling P8); empty for viewers and public/embed pages. */
  bindings: Map<string, AuthoringBinding>;
  catalog: ToolCatalogEntry[];
  /** node id → priority, from the served inventory. */
  priorities: Map<string, HydrationPriority>;
}

export function emptyFrameContext(): FrameContext {
  return {
    editMode: false,
    commentsMode: false,
    selected: null,
    commentCounts: new Map(),
    filters: new Map(),
    bindings: new Map(),
    catalog: [],
    priorities: new Map(),
  };
}

/**
 * A widget's OWN filters: the ones no sibling accepts, so the page-level bar has no control for
 * them. Dashboard-scope specs are excluded deliberately: they belong to the bar, and offering the
 * same dimension in two places invites a viewer to set it twice, differently.
 */
export function widgetFilterMap(catalogue: FilterCatalogue | undefined): Map<string, FilterSpec[]> {
  const out = new Map<string, FilterSpec[]>();
  for (const [nodeId, specs] of Object.entries(catalogue?.byComponent ?? {})) {
    const own = specs.filter((s) => s.scope === "widget" && s.control === "param");
    if (own.length > 0) out.set(nodeId, own);
  }
  return out;
}
