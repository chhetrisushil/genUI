import type { ComponentType } from "@genui/shared";

// ── Client renderer registry ─────────────────────────────────────────────────
// The client analogue of the server's open widget catalogue: maps a component
// `type` → the custom-element tag that renders it. Built-ins seed it at load;
// runtime-registered (user) component types add themselves here so a NEW type
// renders end-to-end without editing a hardcoded switch. A type with no
// registered tag but a declarative A2UI view falls back to the generic
// `gx-a2ui-view` interpreter (handled by the caller).

const REGISTRY = new Map<ComponentType, string>();

/** Map a component type to its custom-element tag. Last registration wins. */
export function registerRenderer(type: ComponentType, tag: string): void {
  REGISTRY.set(type, tag);
}

/** Remove a type's renderer (inverse of `registerRenderer`, for user components). */
export function unregisterRenderer(type: ComponentType): boolean {
  return REGISTRY.delete(type);
}

/** The tag registered for a component type, or undefined if none. */
export function rendererTag(type: ComponentType): string | undefined {
  return REGISTRY.get(type);
}

export function knownRendererTypes(): ComponentType[] {
  return [...REGISTRY.keys()];
}

/** The built-in type → tag map, seeded into the registry at load. Kept exported
 * for back-compat with existing importers. */
export const TAG_FOR_TYPE: Record<ComponentType, string> = {
  timeseries_chart: "gx-timeseries",
  bar_chart: "gx-bar-chart",
  metric_card: "gx-metric-card",
  data_table: "gx-data-table",
  status_card: "gx-status-card",
};

for (const [type, tag] of Object.entries(TAG_FOR_TYPE)) {
  registerRenderer(type, tag);
}
