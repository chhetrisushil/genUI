import type { UserComponentRender } from "@genui/shared";
import {
  type A2UICatalog,
  type CatalogComponentSchema,
  defaultCatalog,
  defineCatalog,
} from "@loomwork/plugin-a2ui";
import type { PlanViewKind } from "../planner/plan";

// ── The widget registry ──────────────────────────────────────────────────────
// The source of truth for what the client can render, which CanonicalDataShape
// each widget consumes, and guidance for the layout composer LLM. Widgets are
// REGISTERED (open set) rather than a closed union, so new output types can be
// added here without a shared-package change. The 5 built-ins register at load;
// SHAPE_FOR_TYPE and CATALOGUE are kept for existing importers.
//
// Each entry ALSO declares an A2UI (Google Agent-to-UI v1.0) component schema —
// `component` type + a JSON-Schema `properties` vocabulary. That schema is the
// portable contract for a catalogue component: the same document drives the
// A2UI egress bridge (any A2UI-compliant client can render a genUI dashboard)
// and, for user-registered components, the client renderer. genUI's own render
// path still binds by opaque handle → CanonicalDataShape; the A2UI schema is the
// declarative *description* of a component, not a second data plane.

/** The catalog id genUI publishes on the A2UI wire (`createSurface.catalogId`). */
export const GENUI_CATALOG_ID = "genui.widgets.v1";

export interface CatalogueEntry {
  type: string;
  /** The CanonicalDataShape discriminant this widget consumes ("timeseries", …).
   * Empty for a STATIC widget (no data / no tool). */
  canonicalShape: string;
  /** The exact shape spec shown to the composer LLM. */
  shape: string;
  goodFor: string;
  defaultSize: { w: number; h: number };
  /** View kinds this widget suits (advisory for the composer). Defaults to any. */
  viewKinds?: PlanViewKind[];
  /** A STATIC widget carries its content inline (config.text) and has NO dataPlan,
   * no tool, no opaque handle — it never hydrates. The unlock for doc/prose output. */
  static?: boolean;
  /**
   * The A2UI catalog schema for this component's props. Optional: a widget
   * registered without one (e.g. a bare third-party `registerWidget`) gets a
   * minimal derived schema (`a2uiSchemaFor`) so the catalog is always complete —
   * A2UI requires every emitted `component` type to resolve in the catalog.
   */
  a2ui?: CatalogComponentSchema;
  /**
   * How a USER-registered component draws itself (a declarative A2UI view or
   * sandboxed code). Absent for built-ins, which render via native gx-* elements.
   * Injected into the served layout's config so the client can draw the component.
   */
  render?: UserComponentRender;
}

const REGISTRY = new Map<string, CatalogueEntry>();

/** type → CanonicalDataShape discriminant. Kept live for existing importers. */
export const SHAPE_FOR_TYPE: Record<string, string> = {};

/** Register a widget type. Call at module load so it's present before any plan
 * is validated. Idempotent (last registration for a type wins). */
export function registerWidget(entry: CatalogueEntry): void {
  REGISTRY.set(entry.type, entry);
  SHAPE_FOR_TYPE[entry.type] = entry.canonicalShape;
}

/** Remove a widget type from the registry. Returns whether it was present.
 * Needed for runtime-registered (user) components — when one is deleted, its type
 * must stop resolving in the catalog, validation, and composer prompt. Built-ins
 * are never removed at runtime; this is the inverse of `registerWidget`. */
export function unregisterWidget(type: string): boolean {
  delete SHAPE_FOR_TYPE[type];
  return REGISTRY.delete(type);
}

export function widgetEntry(type: string): CatalogueEntry | undefined {
  return REGISTRY.get(type);
}

/** Is this a registered widget type? Used to gate LLM-proposed component types. */
export function isKnownWidget(type: string): boolean {
  return REGISTRY.has(type);
}

export function knownWidgetTypes(): string[] {
  return [...REGISTRY.keys()];
}

export function defaultSizeFor(type: string): { w: number; h: number } {
  return REGISTRY.get(type)?.defaultSize ?? { w: 4, h: 3 };
}

/** A static widget carries inline content (config.text) and never hydrates. */
export function isStaticWidget(type: string): boolean {
  return REGISTRY.get(type)?.static === true;
}

export function allWidgets(): CatalogueEntry[] {
  return [...REGISTRY.values()];
}

// ── Per-owner (user-registered) widgets ──────────────────────────────────────
// Built-ins above are global — every user's agent composes with them. A
// user-REGISTERED component is scoped to its owner: it must appear only in that
// owner's composer prompt, validation, and catalog, never leaking into another
// tenant's generation. Built-ins always win a type-name collision.

const USER_REGISTRY = new Map<string, Map<string, CatalogueEntry>>();

/** Register (or replace) an owner's component. Loaded from the DB at boot and on
 * each authoring write; the type then resolves for THAT owner everywhere below. */
export function registerUserWidget(ownerId: string, entry: CatalogueEntry): void {
  let owned = USER_REGISTRY.get(ownerId);
  if (!owned) {
    owned = new Map();
    USER_REGISTRY.set(ownerId, owned);
  }
  owned.set(entry.type, entry);
}

/** Remove an owner's component (on delete). Returns whether it was present. */
export function unregisterUserWidget(ownerId: string, type: string): boolean {
  return USER_REGISTRY.get(ownerId)?.delete(type) ?? false;
}

/** An owner's own components (built-ins excluded). */
export function userWidgets(ownerId: string): CatalogueEntry[] {
  return [...(USER_REGISTRY.get(ownerId)?.values() ?? [])];
}

// ── Owner-aware resolvers ─────────────────────────────────────────────────────
// The primary accessors: resolve a type against the built-ins first, then the
// owner's own components. `ownerId === undefined` means built-ins only (used by
// call sites with no tenant context). The global helpers above stay built-ins-
// only for back-compat.

/** Resolve a widget entry for an owner (built-in first, then owned). */
export function widgetEntryFor(
  ownerId: string | undefined,
  type: string
): CatalogueEntry | undefined {
  return REGISTRY.get(type) ?? (ownerId ? USER_REGISTRY.get(ownerId)?.get(type) : undefined);
}

/** Is `type` a built-in, or one of this owner's components? Gates LLM plans. */
export function isKnownWidgetFor(ownerId: string | undefined, type: string): boolean {
  return widgetEntryFor(ownerId, type) !== undefined;
}

/** Is `type` a STATIC widget (no data / no hydration) for this owner? */
export function isStaticWidgetFor(ownerId: string | undefined, type: string): boolean {
  return widgetEntryFor(ownerId, type)?.static === true;
}

/** The CanonicalDataShape discriminant a widget consumes, for this owner. */
export function shapeFor(ownerId: string | undefined, type: string): string | undefined {
  return widgetEntryFor(ownerId, type)?.canonicalShape || undefined;
}

/** Default grid size for a widget, for this owner. */
export function defaultSizeForOwner(
  ownerId: string | undefined,
  type: string
): { w: number; h: number } {
  return widgetEntryFor(ownerId, type)?.defaultSize ?? { w: 4, h: 3 };
}

/** Built-ins plus this owner's components — the set the composer may draw from. */
export function widgetsFor(ownerId: string | undefined): CatalogueEntry[] {
  return ownerId ? [...REGISTRY.values(), ...userWidgets(ownerId)] : [...REGISTRY.values()];
}

// ── A2UI catalog projection ──────────────────────────────────────────────────
// The registry, expressed as a single A2UI catalog document. This is the
// portable contract Phase-2 client renderers and the Phase-4 egress bridge both
// read. `data` is the canonical-shape payload genUI hydrates and binds into a
// widget; A2UI models it as a JSON-Pointer binding, so a compliant client can
// render the same tree.

const CANONICAL_DATA_PROP = { $ref: "genui_types.json#/CanonicalDataShape" } as const;
const DYNAMIC_STRING = { $ref: "common_types.json#/DynamicString" } as const;

/**
 * The A2UI schema for a widget — its declared schema, or a minimal derived one
 * (data widgets expose a bound `data` prop; static widgets an opaque `config`)
 * so a widget registered without an explicit schema still resolves in the catalog.
 */
export function a2uiSchemaFor(entry: CatalogueEntry): CatalogComponentSchema {
  if (entry.a2ui) return entry.a2ui;
  return {
    component: { const: entry.type },
    properties: entry.static
      ? { config: { type: "object" } }
      : { title: DYNAMIC_STRING, data: CANONICAL_DATA_PROP },
  };
}

/** Assemble the built-ins plus an owner's components into one A2UI catalog
 * document. `ownerId === undefined` yields built-ins only.
 *
 * Includes the A2UI primitive vocabulary (Text/Row/Column/List/Badge/Button) via
 * the plugin's `defaultCatalog`, so the layout root Column and any declarative
 * user component built from primitives resolve in the catalog — A2UI requires
 * every emitted `component` type to be defined. genUI's widget types layer on
 * top and win a name collision. */
export function a2uiCatalogFor(ownerId?: string): A2UICatalog {
  const components: Record<string, CatalogComponentSchema> = { ...defaultCatalog.components };
  for (const entry of widgetsFor(ownerId)) {
    components[entry.type] = a2uiSchemaFor(entry);
  }
  return defineCatalog({ id: GENUI_CATALOG_ID, components });
}

/** The whole built-in registry as an A2UI catalog document. */
export function a2uiCatalog(): A2UICatalog {
  return a2uiCatalogFor(undefined);
}

// ── Built-in widgets ─────────────────────────────────────────────────────────
registerWidget({
  type: "timeseries_chart",
  canonicalShape: "timeseries",
  shape: `{ "type": "timeseries", "series": [ { "label": string, "unit"?: string, "axis"?: "left"|"right", "points": [ { "timestamp": ISO string, "value": number } ] } ] }`,
  goodFor:
    "trends over time; supports multiple series and a dual axis (set axis:'right' on a series with a different unit, e.g. revenue vs stock units)",
  defaultSize: { w: 8, h: 4 },
  viewKinds: ["grid", "stack", "doc"],
  a2ui: {
    component: { const: "timeseries_chart" },
    properties: { title: DYNAMIC_STRING, data: CANONICAL_DATA_PROP },
  },
});
registerWidget({
  type: "bar_chart",
  canonicalShape: "bars",
  shape: `{ "type": "bars", "unit"?: string, "bars": [ { "label": string, "value": number } ] }`,
  goodFor: "categorical comparisons (revenue by region, units by category)",
  defaultSize: { w: 4, h: 4 },
  viewKinds: ["grid", "stack", "doc"],
  a2ui: {
    component: { const: "bar_chart" },
    properties: { title: DYNAMIC_STRING, data: CANONICAL_DATA_PROP },
  },
});
registerWidget({
  type: "metric_card",
  canonicalShape: "metric",
  shape: `{ "type": "metric", "value": number, "unit"?: string, "label"?: string, "deltaPct"?: number }`,
  goodFor: "one headline number with an optional % delta vs previous period",
  defaultSize: { w: 3, h: 2 },
  viewKinds: ["grid", "stack", "doc"],
  a2ui: {
    component: { const: "metric_card" },
    properties: { title: DYNAMIC_STRING, data: CANONICAL_DATA_PROP },
  },
});
registerWidget({
  type: "data_table",
  canonicalShape: "table",
  shape: `{ "type": "table", "columns": [string], "rows": [[string|number|null]] }`,
  goodFor: "ranked lists and detail rows (top products, low-stock items)",
  defaultSize: { w: 6, h: 4 },
  viewKinds: ["grid", "stack", "doc"],
  a2ui: {
    component: { const: "data_table" },
    properties: { title: DYNAMIC_STRING, data: CANONICAL_DATA_PROP },
  },
});
registerWidget({
  type: "status_card",
  canonicalShape: "status",
  shape: `{ "type": "status", "level": "ok"|"warning"|"critical", "headline": string, "detail"?: string }`,
  goodFor: "a judgement/alert derived from the data (stockout risk, anomaly callout)",
  defaultSize: { w: 3, h: 2 },
  viewKinds: ["grid", "stack", "doc"],
  a2ui: {
    component: { const: "status_card" },
    properties: { title: DYNAMIC_STRING, data: CANONICAL_DATA_PROP },
  },
});

// A STATIC prose/note block: model-authored text (config.text), no data source.
// The primitive that makes document-style / narrative output possible.
registerWidget({
  type: "note",
  canonicalShape: "",
  static: true,
  shape: "no data — put the text in config.text (plain text, short paragraphs)",
  goodFor:
    "a narrative paragraph, heading, caption, or takeaway written by you — NO tool, NO reshapeScript; set config.text",
  defaultSize: { w: 12, h: 2 },
  viewKinds: ["doc", "stack", "form", "wizard", "grid"],
  a2ui: {
    component: { const: "note" },
    properties: { text: DYNAMIC_STRING },
  },
});

// A STATIC interactive form (form-as-output): config.form (fields) + config.submit
// ({promptTemplate}). Submitting generates a new dashboard from the values. Like
// `note`, it is data-less (no tool, no handle).
registerWidget({
  type: "form",
  canonicalShape: "",
  static: true,
  shape: "no data — config.form (FormSpec fields) + config.submit ({ promptTemplate })",
  goodFor:
    "an interactive form the user fills to generate a report — config.form.fields + config.submit.promptTemplate; NO tool, NO reshapeScript",
  defaultSize: { w: 12, h: 6 },
  viewKinds: ["form", "wizard", "stack", "doc", "grid"],
  a2ui: {
    component: { const: "form" },
    properties: {
      form: { $ref: "genui_types.json#/FormSpec" },
      submit: { $ref: "genui_types.json#/FormSubmit" },
    },
  },
});

// A STATIC interactive control panel (filter): config.controls (FormSpec fields,
// each field.name binds to a dashboard parameter). Submitting re-hydrates every
// widget that declares that parameter with the chosen value — in place, no
// generation. Data-less like `note`/`form`.
registerWidget({
  type: "controls",
  canonicalShape: "",
  static: true,
  shape:
    "no data — config.controls (FormSpec fields; each field.name is a tool PARAMETER like region/category)",
  goodFor:
    "an interactive filter/parameter panel that re-scopes the dashboard in place — config.controls.fields whose names match the params other widgets take (region, category, granularity); NO tool, NO reshapeScript",
  defaultSize: { w: 12, h: 2 },
  viewKinds: ["grid", "stack", "doc", "form"],
  a2ui: {
    component: { const: "controls" },
    properties: {
      controls: { $ref: "genui_types.json#/FormSpec" },
      submitLabel: { type: "string" },
    },
  },
});

/** Back-compat array view of the registry (built-ins + any later registrations). */
export const CATALOGUE: CatalogueEntry[] = allWidgets();

/** The composer-prompt catalogue listing for an owner: built-ins plus that
 * owner's own components. `ownerId === undefined` lists built-ins only. */
export function catalogueDocFor(ownerId?: string): string {
  return widgetsFor(ownerId)
    .map((e) =>
      e.static
        ? `- ${e.type} (default ${e.defaultSize.w}x${e.defaultSize.h}): ${e.goodFor}`
        : `- ${e.type} (default ${e.defaultSize.w}x${e.defaultSize.h}): ${e.goodFor}\n  reshape output MUST match: ${e.shape}`
    )
    .join("\n");
}

/** Built-ins-only catalogue listing (back-compat). */
export function catalogueDoc(): string {
  return catalogueDocFor(undefined);
}
