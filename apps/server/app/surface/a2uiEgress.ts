import type { CanonicalDataShape, PublicLayoutSchema, UIComponent } from "@genui/shared";
import {
  type A2UIClientMessage,
  type A2UIServerMessage,
  A2UI_VERSION,
  type ActionPayload,
  type ComponentInstance,
  bind,
  column,
  isAction,
} from "@loom/plugin-a2ui";
import { a2uiCatalogFor } from "../compose/catalogue";

// ── A2UI egress projection (Phase 4) ─────────────────────────────────────────
//
// Projects a hydrated genUI dashboard onto the Google A2UI v1.0 wire protocol so
// any A2UI-compliant client can render it — the interop leg of the integration.
// genUI's dashboards are a component tree (PublicLayoutSchema) + canonical data,
// not a streaming loom execution surface, so this builds the A2UI messages
// directly from that snapshot (reusing @loom/plugin-a2ui's wire types, version,
// and the owner's A2UI catalog) rather than folding SURFACE_PATCH events.
//
// The component tree is an adjacency list under a "root" Column; each data
// component binds its canonical payload from the surface data model by JSON
// Pointer (`{ path: "/<componentId>" }`), matching the catalog's `data` prop.
// Static components inline their content. No opaque handles, tools, or params
// cross the wire — only the public layout and already-client-visible data.

export interface DashboardSurfaceOptions {
  /** The A2UI surfaceId emitted on the wire. */
  surfaceId: string;
  /** The dashboard owner — whose catalog (built-ins + their components) applies. */
  ownerId: string;
}

/** Project one genUI component into an A2UI node, populating `dataModel` with any
 * data it binds. */
function projectComponent(
  c: UIComponent,
  data: Record<string, CanonicalDataShape>,
  dataModel: Record<string, unknown>
): ComponentInstance {
  const cfg = c.config ?? {};
  const titled = c.title !== undefined ? { title: c.title } : {};

  // Data component: bind its canonical payload from the data model by pointer.
  if (c.opaqueHandle !== undefined) {
    dataModel[c.id] = data[c.opaqueHandle] ?? null;
    return { id: c.id, component: c.type, ...titled, data: bind(`/${c.id}`) };
  }
  // Static prose (note).
  if (typeof cfg.text === "string") {
    return { id: c.id, component: c.type, ...titled, text: cfg.text };
  }
  // Static form (fields + submit).
  if (cfg.form !== undefined) {
    return { id: c.id, component: c.type, ...titled, form: cfg.form, submit: cfg.submit };
  }
  // User component with a declarative view / static data — expose its data model.
  if (cfg.a2uiView !== undefined || cfg.a2uiData !== undefined) {
    dataModel[c.id] = cfg.a2uiData ?? {};
    return { id: c.id, component: c.type, ...titled, data: bind(`/${c.id}`) };
  }
  // Anything else (e.g. a sandboxed-code component): the type still resolves in
  // the catalog; the client decides how to render it.
  return { id: c.id, component: c.type, ...titled };
}

/**
 * A single `createSurface` message: the full component tree, the owner's catalog
 * id, and the initial data model. This is the handshake a (possibly late-joining)
 * A2UI client needs to render the dashboard.
 */
export function dashboardCreateSurface(
  layout: PublicLayoutSchema,
  data: Record<string, CanonicalDataShape>,
  opts: DashboardSurfaceOptions
): A2UIServerMessage {
  const catalog = a2uiCatalogFor(opts.ownerId);
  const dataModel: Record<string, unknown> = {};
  const nodes: ComponentInstance[] = [];
  for (const c of layout.components) {
    nodes.push(projectComponent(c, data, dataModel));
  }
  // Exactly one node has id "root" (A2UI requirement): a Column of every component.
  const root = column(
    "root",
    layout.components.map((c) => c.id)
  );
  return {
    version: A2UI_VERSION,
    createSurface: {
      surfaceId: opts.surfaceId,
      catalogId: catalog.id,
      components: [root, ...nodes],
      dataModel,
      surfaceProperties: { agentDisplayName: layout.title },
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
