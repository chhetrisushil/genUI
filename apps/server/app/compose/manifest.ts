import type { HydrationPriority } from "@genui/shared";
import { topoWaves } from "../dag/executor";

// ── The Private Execution Manifest (vision doc §7.3) ─────────────────────────
// Server-side only: the deterministic DAG of MCP tool calls + sandboxed
// reshaping that hydrates a saved blueprint with ZERO LLM involvement. It maps
// each opaque handle ("OPQ_001") — the only identity the client ever sees — to
// the tool, pinned input-schema hash, parameters, and reshape script that
// produce its CanonicalDataShape.

export interface ManifestNode {
  id: string;
  componentId: string;
  /** Widget type (e.g. "timeseries_chart") — lets the interpreter pick a
   * built-in reshaper when no script is present. */
  componentType: string;
  /** The opaque handle minted for this node's output — what the client requests. */
  outputHandle: string;
  tool: string;
  /**
   * Tool arguments. Values may be:
   *  - relative-time tokens ("$now", "$now-7d", "$now-1h") resolved at each
   *    hydration, so a saved dashboard always shows fresh data;
   *  - dependency templates ("{{nodes.<id>.output.<dot.path>}}") resolved from
   *    a prior node's raw output.
   * The viewer's userId is injected as `__user` at call time — never stored.
   */
  params: Record<string, unknown>;
  dependsOn: string[];
  /** Input-schema pin from listTools at compose time; verified per call (schemaDrift). */
  expectedSchemaHash: string;
  /** Reshape raw tool output → CanonicalDataShape. `script` present = LLM-authored
   * (runs in the QuickJS sandbox); absent = use the built-in reshaper for
   * (tool, componentType). */
  reshape: { script?: string };
  priority: HydrationPriority;
  /**
   * Parameters this node's TOOL accepts as filters, captured from its input
   * schema at compose time (and pinned by the same `expectedSchemaHash`).
   *
   * A superset of the keys in `params`: generation bakes only what the plan
   * asked for, while the tool may accept more — a region filter is real whether
   * or not the composer thought to set one. Holding the whole accepted set is
   * what lets a viewer filter by a dimension the plan never touched, WITHOUT
   * reintroducing the hazard the old rule guarded against: an override is still
   * only ever applied to a node whose schema declares it.
   */
  filterable?: string[];
}

export interface PrivateExecutionManifest {
  nodes: ManifestNode[];
}

export function nodeByHandle(
  manifest: PrivateExecutionManifest,
  handle: string
): ManifestNode | undefined {
  return manifest.nodes.find((n) => n.outputHandle === handle);
}

/** The requested nodes plus their transitive dependsOn closure, topo-sorted into waves. */
export function selectWaves(
  manifest: PrivateExecutionManifest,
  handles: string[]
): ManifestNode[][] {
  const byId = new Map(manifest.nodes.map((n) => [n.id, n]));
  const needed = new Map<string, ManifestNode>();
  const visit = (node: ManifestNode) => {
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

const TIME_TOKEN = /^\$now(?:-(\d+)([hdw]))?$/;

/** Resolve "$now-7d" style tokens against the current clock. */
export function resolveTimeToken(value: unknown, now: Date): unknown {
  if (typeof value !== "string") return value;
  const m = TIME_TOKEN.exec(value);
  if (!m) return value;
  if (m[1] === undefined) return now.toISOString();
  const n = Number(m[1]);
  const unitMs = m[2] === "h" ? 3600000 : m[2] === "d" ? 86400000 : 604800000;
  return new Date(now.getTime() - n * unitMs).toISOString();
}

const DEP_TEMPLATE = /^\{\{nodes\.([^.}]+)\.output\.(.+)\}\}$/;

/**
 * Read a dotted path (with optional [i] indices) out of a raw output.
 *
 * OWN PROPERTIES ONLY. The path is written by the MODEL (inside a
 * `{{nodes.…}}` template) and walked over a tool response, so an unguarded
 * lookup lets a generated plan reach `constructor`, `__proto__` or `toString`
 * and pull a function or a shared prototype out of what is supposed to be data.
 * Nothing downstream would report it either: a function silently disappears at
 * `JSON.stringify`, leaving the tool invoked without an argument it required.
 * Legitimate data is JSON, and JSON has only own properties, so this costs
 * nothing real.
 */
export function resolvePath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    const m = /^([^[\]]+)((\[\d+\])*)$/.exec(part);
    if (!m || cur === null || typeof cur !== "object") return undefined;
    if (!Object.hasOwn(cur, m[1])) return undefined;
    cur = (cur as Record<string, unknown>)[m[1]];
    const indices = m[2].match(/\d+/g);
    if (indices) {
      for (const idx of indices) {
        if (!Array.isArray(cur)) return undefined;
        cur = cur[Number(idx)];
      }
    }
  }
  return cur;
}

const PAST_TOKEN = /^\$now-\d+[hdw]$/;

/** Bucket size that keeps a time-series readable for a given span, within the
 * tools' granularity enum (hour|day|week) — matches the composer's own heuristic
 * (hour ≤3d, day ≤90d, week beyond). Applied only when the picker overrode the
 * window, so a 12-month view isn't 365 daily points and a 24h view gains hourly
 * detail. */
export function adaptiveGranularity(fromIso: string, toIso: string): "hour" | "day" | "week" {
  const spanDays = (Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000;
  if (spanDays <= 3) return "hour";
  if (spanDays <= 90) return "day";
  return "week";
}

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
  node: ManifestNode,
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
