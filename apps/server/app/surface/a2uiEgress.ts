import type { CanonicalDataShape } from "@genui/shared";
import type { Blueprint, Widget } from "@loomwork/blueprint-runtime";
import {
  type A2UIClientMessage,
  type A2UIServerMessage,
  A2UI_VERSION,
  type ActionPayload,
  type ComponentInstance,
  bind,
  column,
  isAction,
} from "@loomwork/plugin-a2ui";
import { a2uiCatalogFor } from "../compose/catalogue";
import {
  flattenWidgets,
  handleOf,
  inReadingOrder,
  isRedacted,
  typeOf,
} from "../experience/blueprintWidgets";

// ── A2UI egress projection (Phase 4; ported to the compiled Blueprint in slice 6.2) ──────────
//
// Projects a hydrated genUI dashboard onto the Google A2UI v1.0 wire protocol so
// any A2UI-compliant client can render it — the interop leg of the integration.
// A dashboard is the Blueprint a viewer is served (`experienceWire`: already compiled for
// the viewer's locale and clearance, a restricted node already a bare placeholder) + canonical
// data, not a streaming loom execution surface, so this builds the A2UI messages directly from
// that snapshot (reusing @loomwork/plugin-a2ui's wire types, version, and the owner's A2UI catalog)
// rather than folding SURFACE_PATCH events.
//
// The component tree is an adjacency list under a "root" Column; each data
// component binds its canonical payload from the surface data model by JSON
// Pointer (`{ path: "/<componentId>" }`), matching the catalog's `data` prop.
// Static components inline their content. No opaque handles, tools, scripts or params
// cross the wire — a Blueprint binding names a hydration path and nothing else, and the data
// model is keyed by component id, never by handle.

export interface DashboardSurfaceOptions {
  /** The A2UI surfaceId emitted on the wire. */
  surfaceId: string;
  /** The dashboard owner — whose catalog (built-ins + their components) applies. */
  ownerId: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Project one compiled widget into an A2UI node, populating `dataModel` with any data it binds. */
function projectWidget(
  w: Widget,
  data: Record<string, CanonicalDataShape>,
  dataModel: Record<string, unknown>
): ComponentInstance {
  // A withheld widget is a bare placeholder: no title, props, text or data.
  if (isRedacted(w)) return { id: w.id, component: "redacted" };
  const props = w.props;
  const component = typeOf(w);
  const titled = w.title !== undefined && w.title !== "" ? { title: w.title } : {};

  // Data component: bind its canonical payload from the data model by pointer.
  const handle = handleOf(w);
  if (handle !== undefined) {
    dataModel[w.id] = data[handle] ?? null;
    return { id: w.id, component, ...titled, data: bind(`/${w.id}`) };
  }
  // Static prose (note).
  if (typeof props.text === "string") {
    return { id: w.id, component, ...titled, text: props.text };
  }
  // Static form (fields + submit).
  if (props.form !== undefined) {
    return { id: w.id, component, ...titled, form: props.form, submit: props.submit };
  }
  // User component with a declarative view / static data — expose its data model.
  if (props.view !== undefined || props.data !== undefined) {
    dataModel[w.id] = isRecord(props.data) ? props.data : {};
    return { id: w.id, component, ...titled, data: bind(`/${w.id}`) };
  }
  // Anything else (e.g. a sandboxed-code component): the type still resolves in
  // the catalog; the client decides how to render it.
  return { id: w.id, component, ...titled };
}

/**
 * A single `createSurface` message: the full component tree, the owner's catalog
 * id, and the initial data model. This is the handshake a (possibly late-joining)
 * A2UI client needs to render the dashboard.
 */
export function dashboardCreateSurface(
  blueprint: Blueprint,
  data: Record<string, CanonicalDataShape>,
  opts: DashboardSurfaceOptions
): A2UIServerMessage {
  const catalog = a2uiCatalogFor(opts.ownerId);
  const dataModel: Record<string, unknown> = {};
  const widgets = inReadingOrder(flattenWidgets(blueprint)).map((f) => f.widget);
  const nodes: ComponentInstance[] = widgets.map((w) => projectWidget(w, data, dataModel));
  // Exactly one node has id "root" (A2UI requirement): a Column of every component.
  const root = column(
    "root",
    widgets.map((w) => w.id)
  );
  return {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: opts.surfaceId,
      catalogId: catalog.id,
      components: [root, ...nodes],
      dataModel,
      surfaceProperties: { agentDisplayName: blueprint.title },
    },
  };
}

/** Tear down the surface on the client. */
export function dashboardDeleteSurface(surfaceId: string): A2UIServerMessage {
  return { version: A2UI_VERSION, deleteSurface: { surfaceId } };
}

/**
 * Normalize an inbound client message into an action for THIS surface, or `null`
 * if it isn't an `action` targeting it. The caller decides how to turn the action
 * into a genUI effect (e.g. a refine or a form submit).
 */
export function ingestDashboardAction(
  surfaceId: string,
  message: A2UIClientMessage
): ActionPayload | null {
  if (!isAction(message)) return null;
  return message.action.surfaceId === surfaceId ? message.action : null;
}

/** The A2UI surfaceId for a dashboard (stable, addressable on a shared connection). */
export function dashboardSurfaceId(dashboardId: string): string {
  return `dashboard:${dashboardId}`;
}
