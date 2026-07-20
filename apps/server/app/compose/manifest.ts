import type { HydrationPriority } from "@genui/shared";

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

  const waves: ManifestNode[][] = [];
  const placed = new Set<string>();
  let remaining = [...needed.values()];
  while (remaining.length > 0) {
    const wave = remaining.filter((n) => n.dependsOn.every((d) => placed.has(d) || !needed.has(d)));
    if (wave.length === 0) {
      // Dependency cycle — degrade to one final wave rather than looping forever.
      waves.push(remaining);
      break;
    }
    waves.push(wave);
    for (const n of wave) placed.add(n.id);
    remaining = remaining.filter((n) => !placed.has(n.id));
  }
  return waves;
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

/** Read a dotted path (with optional [i] indices) out of a raw output. */
export function resolvePath(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split(".")) {
    const m = /^([^[\]]+)((\[\d+\])*)$/.exec(part);
    if (!m || cur === null || typeof cur !== "object") return undefined;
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
function adaptiveGranularity(fromIso: string, toIso: string): "hour" | "day" | "week" {
  const spanDays = (Date.parse(toIso) - Date.parse(fromIso)) / 86_400_000;
  if (spanDays <= 3) return "hour";
  if (spanDays <= 90) return "day";
  return "week";
}

/**
 * Resolve a node's params: time tokens against `now`, dependency templates
 * against completed nodes' raw outputs, and inject the viewer as `__user`.
 *
 * When `range` is provided (the picker overrode the window), the "$now" anchor
 * resolves to its `toIso` and any relative-past token ("$now-Nx") to its
 * `fromIso` — so the whole dashboard re-fetches for the picked window.
 */
export function resolveParams(
  node: ManifestNode,
  rawOutputs: Map<string, unknown>,
  userId: string,
  now: Date,
  range?: { fromIso: string; toIso: string }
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
  out.__user = userId;
  // When the picker overrode the window, adapt the bucket size to the new span
  // (only if this widget uses a granularity param — leave others untouched).
  if (range !== undefined && typeof out.granularity === "string") {
    out.granularity = adaptiveGranularity(range.fromIso, range.toIso);
  }
  return out;
}
