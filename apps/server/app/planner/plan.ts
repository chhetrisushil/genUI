import { type MessageLike, messageOf } from "@genui/i18n";
import {
  type FilterCatalogue,
  type FilterSource,
  deriveFilterCatalogue,
  filterableParams,
} from "@genui/shared";
import type { ComposePlan, PlannedComponent } from "../compose/validate";

// ── The planner's PLAN IR (slice 6.3 D1c, ruling U-P) ────────────────────────
// The composer (`compose/validate.ts` `ComposePlan`, the shape the MODEL writes) lowers to two
// halves that the rest of the planner works in: a LAYOUT (what is drawn, opaque handles only) and
// a MANIFEST of STEPS (the server-side tool calls that feed each handle). `irToExperience`
// / `diffIr` (`experience/convert.ts`) materialise them as an Experience, and the revise
// prompt is built by projecting an Experience back to them.
//
// This is an INTERNAL representation, not a stored or served one: it is never persisted (the
// Experience is the only source of truth), never sent on the wire, and never exported from
// `@genui/shared`. The shapes are what `PublicLayoutSchema` / `PrivateExecutionManifest` /
// `ManifestNode` were, byte for byte, so the prompts, the corpus and every planner result are
// unchanged (`planEquivalence.test.ts` pins that against a golden captured before the rename).

export type PlanPriority = "P0" | "P1" | "P2";
export interface PlanPosition {
  x: number;
  y: number;
  w: number;
  h: number;
}
/** How a view arranges its components. "grid" is the 12-column dashboard; the rest are flows. */
export type PlanViewKind = "grid" | "form" | "wizard" | "doc" | "stack";
/** A named section of the layout. A layout with no `views` is one implicit grid. */
export interface PlanView {
  id: string;
  kind: PlanViewKind;
  title?: MessageLike;
}
/** A named relative window the time-range picker offers. */
export type PlanTimeRangePreset = "24h" | "7d" | "30d" | "90d" | "12m";
export interface PlanTimeRange {
  preset?: PlanTimeRangePreset;
  from?: string;
  to?: string;
}
export interface PlanComponent {
  id: string;
  /** Open: the widget registry (`compose/catalogue.ts`) is the source of truth. */
  type: string;
  title?: MessageLike;
  /** WHAT = the primary requested metric; WHY = supporting context. */
  role?: "what" | "why";
  position: PlanPosition;
  /** The view this component belongs to (omit => the first view). */
  viewId?: string;
  /** Opaque data pointer, e.g. "OPQ_001": the identity a data component's handle carries. */
  opaqueHandle?: string;
  priority: PlanPriority;
  config?: Record<string, unknown>;
}
export interface PlanLayout {
  /** The dashboard id (the name predates the Experience). */
  blueprintId: string;
  title: MessageLike;
  /** The flat, canonical component list: every component across every view. */
  components: PlanComponent[];
  views?: PlanView[];
  /** The default window the time-range picker seeds from, when any widget is time-bound. */
  timeRange?: PlanTimeRange;
  /** Every dimension the dashboard can be re-scoped by, captured from the tools' input schemas. */
  filters?: FilterCatalogue;
}

/** One tool call feeding a data component's handle (the step the provider is built from). */
export interface PlanStep {
  id: string;
  componentId: string;
  /** Widget type (e.g. "timeseries_chart"): picks the built-in reshaper when there is no script. */
  componentType: string;
  /** The opaque handle minted for this step's output. */
  outputHandle: string;
  tool: string;
  /**
   * Tool arguments. Values may be relative-time tokens ("$now", "$now-7d") resolved at each
   * hydration, or dependency templates ("{{nodes.<id>.output.<dot.path>}}") resolved from a prior
   * step's raw output. The viewer's userId is injected as `__user` at call time, never stored.
   */
  params: Record<string, unknown>;
  dependsOn: string[];
  /** Input-schema pin from listTools at compose time; verified per call (schemaDrift). */
  expectedSchemaHash: string;
  /** `script` present = LLM-authored (QuickJS); absent = the built-in reshaper for (tool, componentType). */
  reshape: { script?: string };
  priority: PlanPriority;
  /**
   * The parameters this step's TOOL accepts as filters, captured from its input schema at compose
   * time (a superset of the keys in `params`): what lets a viewer filter by a dimension the plan
   * never touched without applying an override a tool will not accept.
   */
  filterable?: string[];
}
export interface PlanManifest {
  nodes: PlanStep[];
}
/** The two halves a plan lowers to. */
export interface PlanIr {
  layout: PlanLayout;
  manifest: PlanManifest;
}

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

/**
 * Mint opaque handles and split the plan. `pins` maps tool name -> input-schema hash captured from
 * listTools at compose time; `schemas` maps tool name -> that same input schema, which is where the
 * dashboard's filter surface comes from (see `deriveFilterCatalogue`). Omitting `schemas` yields
 * the pre-filter IR unchanged.
 */
export function planToIr(
  plan: ComposePlan,
  blueprintId: string,
  title: string,
  pins: Map<string, string>,
  schemas?: Map<string, Record<string, unknown>>
): PlanIr {
  const components = normalizePositions(plan.components);
  const uiComponents: PlanComponent[] = [];
  const nodes: PlanStep[] = [];

  // Handles number only DATA components (contiguous OPQ_001...), so a static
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
    // A STATIC component (no dataPlan) carries its content inline in config:
    // no opaque handle, no step, never hydrates.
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
    // Emit `views` only when the plan declares them: a plain dashboard stays a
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
 * The composer-contract plan an IR stands for: what the refine prompt shows the model as "the
 * current dashboard". The planner projects the head's Experience to an IR and back (nothing stores
 * a layout or a manifest any more, 6.3 D1b); `summary` is empty because the model's context here
 * is the structure, never a prior instruction.
 */
export function irToPlan(ir: PlanIr): ComposePlan {
  const nodeByComponent = new Map(ir.manifest.nodes.map((n) => [n.componentId, n]));
  return {
    summary: "",
    ...(ir.layout.views !== undefined && {
      // Destructured, not spread-then-overridden: a spread keeps `title` in the
      // inferred type as MessageLike, and the plan's views are plain strings.
      views: ir.layout.views.map(({ title, ...rest }) => ({
        ...rest,
        ...(title !== undefined && { title: messageOf(title) }),
      })),
    }),
    components: ir.layout.components.map((c) => {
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
      // Static components have no step and no dataPlan.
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
