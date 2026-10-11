import { topoWaves } from "../dag/executor";
import { adaptiveGranularity, resolveTimeToken } from "../hydrate/timeTokens";
import type { PlanManifest, PlanStep } from "../planner/plan";
import { resolvePath } from "./paths";

// ── Plan steps: selection and argument resolution (re-homed from compose/manifest.ts, 6.3 D1c) ──
// A step is one tool call feeding a data component's handle (`PlanStep`, `planner/plan.ts`). The
// planner samples its plan through `selectWaves` + `resolveParams`; the hydrate and variant paths
// resolve a step's arguments through `resolveParams` too.

export function nodeByHandle(manifest: PlanManifest, handle: string): PlanStep | undefined {
  return manifest.nodes.find((n) => n.outputHandle === handle);
}

/** The requested nodes plus their transitive dependsOn closure, topo-sorted into waves. */
export function selectWaves(manifest: PlanManifest, handles: string[]): PlanStep[][] {
  const byId = new Map(manifest.nodes.map((n) => [n.id, n]));
  const needed = new Map<string, PlanStep>();
  const visit = (node: PlanStep) => {
    if (needed.has(node.id)) return;
    needed.set(node.id, node);
    for (const dep of node.dependsOn) {
      const d = byId.get(dep);
      if (d) visit(d);
    }
  };
  for (const h of handles) {
    const n = nodeByHandle(manifest, h);
    if (n) visit(n);
  }

  // Order the selected closure into dependency waves via the shared scheduler
  // (deps outside the closure are treated as satisfied — same as before).
  return topoWaves([...needed.values()]);
}

const DEP_TEMPLATE = /^\{\{nodes\.([^.}]+)\.output\.(.+)\}\}$/;

const PAST_TOKEN = /^\$now-\d+[hdw]$/;

/** Whether an argument is fed by another node: a `{{nodes.…}}` template, alone or nested. */
function isNodeFed(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith("{{nodes.");
  if (Array.isArray(value)) return value.some(isNodeFed);
  if (value !== null && typeof value === "object") return Object.values(value).some(isNodeFed);
  return false;
}

/**
 * Resolve a node's params: time tokens against `now`, dependency templates
 * against completed nodes' raw outputs, and inject the viewer as `__user`.
 *
 * When `range` is provided (the picker overrode the window), the "$now" anchor
 * resolves to its `toIso` and any relative-past token ("$now-Nx") to its
 * `fromIso` — so the whole dashboard re-fetches for the picked window.
 *
 * When `paramOverrides` is provided (a control/filter panel), each override is
 * applied ONLY to nodes whose TOOL accepts that parameter — either because the
 * plan baked it or because the node's captured `filterable` set (read from the
 * pinned input schema at compose time) names it. So a filter reaches every
 * widget parameterized by it, including ones the plan left at the tool's own
 * default, and still never injects a param a tool won't accept.
 * A blank value (""/[]) clears the filter (the baked default is kept).
 */
export function resolveParams(
  node: PlanStep,
  rawOutputs: Map<string, unknown>,
  userId: string,
  now: Date,
  range?: { fromIso: string; toIso: string },
  paramOverrides?: Record<string, unknown>
): Record<string, unknown> {
  const resolveValue = (v: unknown): unknown => {
    if (typeof v === "string") {
      const dep = DEP_TEMPLATE.exec(v);
      if (dep) return resolvePath(rawOutputs.get(dep[1]), dep[2]);
      if (range !== undefined) {
        if (v === "$now") return range.toIso;
        if (PAST_TOKEN.test(v)) return range.fromIso;
      }
      return resolveTimeToken(v, now);
    }
    if (Array.isArray(v)) return v.map(resolveValue);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveValue(x)]));
    }
    return v;
  };
  const out = resolveValue(node.params) as Record<string, unknown>;
  // Control-panel overrides: replace a declared param with the filter value. Only
  // keys the node already declares are touched (never "__user"), and blank values
  // are ignored so an "All" selection falls back to the widget's baked default.
  if (paramOverrides !== undefined) {
    for (const [key, value] of Object.entries(paramOverrides)) {
      if (key === "__user") continue;
      // Accepted = baked by the plan, or named by the schema-derived filterable
      // set. A node bound to a dependency template is excluded at capture time:
      // overriding an argument fed by another node breaks the DAG, not the filter.
      // An argument fed by another node — a template alone or anywhere inside a list/object — is
      // never overridable, even when a pre-fix `filterable` set names it.
      const baked = Object.hasOwn(node.params, key);
      const accepted = baked || (node.filterable?.includes(key) ?? false);
      if (!accepted || (baked && isNodeFed(node.params[key]))) continue;
      const blank = value === "" || (Array.isArray(value) && value.length === 0);
      if (!blank) out[key] = value;
    }
  }
  out.__user = userId;
  // When the picker overrode the window, adapt the bucket size to the new span
  // (only if this widget uses a granularity param — leave others untouched).
  if (range !== undefined && typeof out.granularity === "string") {
    out.granularity = adaptiveGranularity(range.fromIso, range.toIso);
  }
  return out;
}
