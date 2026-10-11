import { messageOf } from "@genui/i18n";
import type { FilterSource, PublicLayoutSchema, UIComponent } from "@genui/shared";
import { deriveFilterCatalogue, filterableParams } from "@genui/shared";
import { widgetEntryFor } from "./catalogue";
import type { ManifestNode, PrivateExecutionManifest } from "./manifest";
import type { ComposePlan, PlannedComponent } from "./validate";

// Projection of an LLM ComposePlan into the two persisted artifacts:
//  - PublicLayoutSchema (client-facing, opaque handles only)
//  - PrivateExecutionManifest (server-only DAG)
// …and the reverse (plan reconstruction) for the refine loop, so the stored
// checkpoint remains the single source of truth.

/** Greedy top-down normalization: preserve order, push overlapping widgets down. */
export function normalizePositions(components: PlannedComponent[]): PlannedComponent[] {
  const placed: { x: number; y: number; w: number; h: number }[] = [];
  const overlaps = (a: { x: number; y: number; w: number; h: number }) =>
    placed.some((b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h);
  return [...components]
    .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
    .map((c) => {
      const pos = {
        ...c.position,
        x: Math.min(c.position.x, 12 - Math.min(c.position.w, 12)),
        w: Math.min(c.position.w, 12),
      };
      while (overlaps(pos)) pos.y += 1;
      placed.push(pos);
      return { ...c, position: pos };
    });
}

export interface ComposedArtifacts {
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
}

/**
 * Enrich a layout for serving: inject each USER component's render definition
 * into its config so the client can draw it (built-ins render via native
 * elements and are untouched). Keyed on the dashboard OWNER — a shared/experiment
 * viewer still sees the owner's component, per the owner-scoped catalogue. Pure;
 * returns a shallow copy, leaving the stored layout unchanged so a later edit to
 * a component definition reflects on next serve.
 *
 * A declarative component's tree lands at `config.a2uiView`; sandboxed code lands
 * at `config.a2uiCode`. The Phase-2 `widget-frame` renders `a2uiView` already;
 * `a2uiCode` routes to the Phase-3a sandbox.
 */
export function injectUserRender(layout: PublicLayoutSchema, ownerId: string): PublicLayoutSchema {
  let touched = false;
  const components = layout.components.map((c) => {
    const render = widgetEntryFor(ownerId, c.type)?.render;
    if (!render) return c;
    touched = true;
    const config = { ...(c.config ?? {}) };
    if (render.kind === "declarative") config.a2uiView = render.view;
    else config.a2uiCode = render.code;
    return { ...c, config };
  });
  return touched ? { ...layout, components } : layout;
}

/**
 * Mint opaque handles and split the plan. `pins` maps tool name → input-schema
 * hash captured from listTools at compose time; `schemas` maps tool name → that
 * same input schema, which is where the dashboard's filter surface comes from
 * (see `deriveFilterCatalogue`). Omitting `schemas` yields the pre-filter
 * artifacts unchanged.
 */
export function planToArtifacts(
  plan: ComposePlan,
  blueprintId: string,
  title: string,
  pins: Map<string, string>,
  schemas?: Map<string, Record<string, unknown>>
): ComposedArtifacts {
  const components = normalizePositions(plan.components);
  const uiComponents: UIComponent[] = [];
  const nodes: ManifestNode[] = [];

  // Handles number only DATA components (contiguous OPQ_001…), so a static
  // component mixed in doesn't leave a gap in the sequence.
  let handleN = 0;
  const filterSources: FilterSource[] = [];
  for (const c of components) {
    const base = {
      id: c.id,
      type: c.type,
      title: c.title,
      role: c.role,
      position: c.position,
      ...(c.viewId !== undefined && { viewId: c.viewId }),
      priority: c.priority,
      config: c.config,
    };
    // A STATIC component (no dataPlan) carries its content inline in config —
    // no opaque handle, no manifest node, never hydrates.
    if (c.dataPlan === undefined) {
      uiComponents.push(base);
      continue;
    }
    handleN += 1;
    const handle = `OPQ_${String(handleN).padStart(3, "0")}`;
    uiComponents.push({ ...base, opaqueHandle: handle });
    const inputSchema = schemas?.get(c.dataPlan.tool);
    if (inputSchema !== undefined) {
      filterSources.push({
        componentId: c.id,
        tool: c.dataPlan.tool,
        params: c.dataPlan.params,
        inputSchema,
      });
    }
    nodes.push({
      id: c.id,
      componentId: c.id,
      componentType: c.type,
      outputHandle: handle,
      tool: c.dataPlan.tool,
      params: c.dataPlan.params,
      dependsOn: c.dataPlan.dependsOn,
      expectedSchemaHash: pins.get(c.dataPlan.tool) ?? "",
      reshape: c.dataPlan.reshapeScript ? { script: c.dataPlan.reshapeScript } : {},
      priority: c.priority,
      // Captured now, alongside the schema pin it is derived from: at hydrate
      // time the tool list may have moved on, and a filter must mean what it
      // meant when the dashboard was composed.
      ...(inputSchema !== undefined && {
        filterable: filterableParams({
          componentId: c.id,
          tool: c.dataPlan.tool,
          params: c.dataPlan.params,
          inputSchema,
        }),
      }),
    });
  }

  // Widget-level and dashboard-level filters, in one pass over the same sources.
  const filters = filterSources.length > 0 ? deriveFilterCatalogue(filterSources) : undefined;

  return {
    // Emit `views` only when the plan declares them — a plain dashboard stays a
    // viewless (implicit single grid) layout, byte-identical to before.
    layout: {
      blueprintId,
      title,
      components: uiComponents,
      ...(plan.views !== undefined && plan.views.length > 0 && { views: plan.views }),
      ...(filters !== undefined && { filters }),
    },
    manifest: { nodes },
  };
}

/**
 * Rebuild the composer-contract plan from a layout + manifest pair (the planner's revise prompt).
 * Not a stored checkpoint any more (6.3 D1b: nothing persists a layout/manifest); the planner
 * projects the head's Experience to artifacts and back (D1c retires this with the artifact model).
 */
export function planFromCheckpoint(ckpt: {
  label: string;
  editorLabel?: string;
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
}): ComposePlan {
  const nodeByComponent = new Map(ckpt.manifest.nodes.map((n) => [n.componentId, n]));
  return {
    // The instruction/prompt that made this checkpoint (editor-only since the privacy rulings;
    // the stored `label` is then the neutral one) — the model's context, never a viewer's.
    summary: ckpt.editorLabel ?? ckpt.label,
    ...(ckpt.layout.views !== undefined && {
      // Destructured, not spread-then-overridden: a spread keeps `title` in the
      // inferred type as MessageLike, and the plan's views are plain strings.
      views: ckpt.layout.views.map(({ title, ...rest }) => ({
        ...rest,
        ...(title !== undefined && { title: messageOf(title) }),
      })),
    }),
    components: ckpt.layout.components.map((c) => {
      const node = nodeByComponent.get(c.id);
      const base = {
        id: c.id,
        type: c.type,
        title: messageOf(c.title ?? c.id),
        role: c.role ?? "why",
        position: c.position,
        ...(c.viewId !== undefined && { viewId: c.viewId }),
        priority: c.priority,
        config: (c.config ?? {}) as Record<string, unknown>,
      };
      // Static components have no manifest node and no dataPlan.
      if (node === undefined) return base;
      return {
        ...base,
        dataPlan: {
          tool: node.tool,
          params: node.params,
          dependsOn: node.dependsOn,
          // Omit when a built-in reshaper is used (no stored script).
          ...(node.reshape.script ? { reshapeScript: node.reshape.script } : {}),
        },
      };
    }),
  };
}
