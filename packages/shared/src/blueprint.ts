/**
 * The authoring **blueprint** — the versioned, content-addressed artifact of the
 * developer/authoring workflow (GenUI Authoring Platform §3). It is deliberately
 * a DIFFERENT representation from the end-user `PublicLayoutSchema` (layout.ts):
 *
 *   - Layout is a **container/slot tree with stable node IDs and fractional
 *     sibling ordering** — NOT the flat list of absolute `(x,y,w,h)` widgets the
 *     runtime renders. Absolute coordinates are computed at render time and never
 *     persisted. This is the load-bearing decision that makes fork and merge
 *     tractable: with absolute coordinates every insertion shifts neighbours and
 *     every concurrent edit collides positionally even when intents are disjoint.
 *   - `order` is a LexoRank-style fractional index (a string), so two authors
 *     inserting siblings concurrently mint non-colliding keys without coordination.
 *
 * Everything in this module is **pure and isomorphic** (no Node/DOM/crypto): the
 * loom-free browser authoring client and the CJS server share one implementation
 * of the reducer, the replay fold, and the three-plane merge. Content-addressing
 * (the `versionHash`) is assigned server-side where a real SHA-256 lives — this
 * module only defines the canonical shape that gets hashed (`blueprintArtifact`).
 */
import { z } from "zod";
import { stableStringify } from "./json.js";
import { describeLocalizationConflict, localizationMergeConflicts } from "./localization-merge.js";

// ── §3.1 Layout plane ────────────────────────────────────────────────────────

/** Stable across every edit and re-layout. Minted once, never reused. */
export const NodeId = z.string().min(1);
/** LexoRank-style fractional index; siblings sort by ascending string compare. */
export const OrderKey = z.string().min(1);

export interface ContainerNode {
  id: string;
  order: string;
  kind: "container";
  direction: "row" | "column" | "grid";
  span: number;
  gap?: number;
  children: LayoutNode[];
}

export interface WidgetNode {
  id: string;
  order: string;
  kind: "widget";
  span: number;
  component: { name: string; version: string };
  props: Record<string, unknown>;
  binding?: { opaqueHandle: string; priority: "P0" | "P1" | "P2" };
}

export type LayoutNode = ContainerNode | WidgetNode;

export const LayoutNode: z.ZodType<LayoutNode> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      id: NodeId,
      order: OrderKey,
      kind: z.literal("container"),
      direction: z.enum(["row", "column", "grid"]),
      span: z.number().int().min(1).max(12),
      gap: z.number().optional(),
      children: z.array(LayoutNode),
    }),
    z.object({
      id: NodeId,
      order: OrderKey,
      kind: z.literal("widget"),
      span: z.number().int().min(1).max(12),
      component: z.object({ name: z.string(), version: z.string() }),
      props: z.record(z.unknown()),
      binding: z
        .object({ opaqueHandle: z.string(), priority: z.enum(["P0", "P1", "P2"]) })
        .optional(),
    }),
  ])
) as z.ZodType<LayoutNode>;

// ── §3.2 Provider plane ──────────────────────────────────────────────────────

export const MCPToolNode = z.object({
  stepId: z.string(),
  toolName: z.string(),
  toolVersion: z.string(),
  toolSchemaHash: z.string(), // pinned from the registry at plan time — makes drift detectable
  arguments: z.record(z.unknown()), // may carry {{steps.<id>.output.<path>}}
  dependsOn: z.array(z.string()).default([]),
  idempotent: z.boolean().default(true),
});
export type MCPToolNode = z.infer<typeof MCPToolNode>;

export const ProviderSpec = z.object({
  opaqueHandle: z.string(),
  executionGraph: z.array(MCPToolNode),
  reshaping: z.object({
    engine: z.enum(["JSONPath", "QuickJS"]),
    scriptRef: z.string(), // content-addressed
  }),
  outputShapeHash: z.string(),
  cachePolicy: z.object({
    ttlSeconds: z.number(),
    scope: z.enum(["principal", "global"]),
  }),
});
export type ProviderSpec = z.infer<typeof ProviderSpec>;

// ── §3.3 Blueprint ───────────────────────────────────────────────────────────

export const VocabularyFloor = z.object({
  minSdkVersion: z.string(),
  components: z.array(z.object({ name: z.string(), version: z.string() })),
});
export type VocabularyFloor = z.infer<typeof VocabularyFloor>;

export const SourceKind = z.enum([
  "figma",
  "stitch",
  "screenshot",
  "prd",
  "prompt",
  "merge",
  "repair",
]);
export type SourceKind = z.infer<typeof SourceKind>;

export const Blueprint = z.object({
  blueprintId: z.string(), // names a LINEAGE
  versionHash: z.string(), // names an ARTIFACT (content address); "" until persisted
  parents: z.array(z.string()), // 0 = genesis, 1 = linear, 2 = merge
  layout: LayoutNode,
  providers: z.record(z.string(), ProviderSpec),
  vocabularyFloor: VocabularyFloor,
  meta: z.object({
    author: z.string(),
    createdAt: z.string(),
    sourceKind: SourceKind,
  }),
});
export type Blueprint = z.infer<typeof Blueprint>;

/**
 * The canonical, hashable projection of a blueprint: everything that identifies
 * the ARTIFACT, minus the `versionHash` itself (which is the hash of this) and
 * minus `meta` (authorship/timestamps are not part of the artifact's identity —
 * two authors producing byte-identical layout+providers converge on one hash,
 * which is exactly what content-addressing wants). `parents` IS included: a
 * genesis and a same-content edit-back are distinct nodes in the version graph.
 */
export function blueprintArtifact(bp: Blueprint): unknown {
  return {
    blueprintId: bp.blueprintId,
    parents: [...bp.parents].sort(),
    layout: bp.layout,
    providers: bp.providers,
    vocabularyFloor: bp.vocabularyFloor,
  };
}

// ── §3.4 Operations ──────────────────────────────────────────────────────────
// Every authoring mutation is a semantic Operation, never a state diff. Ops are
// the merge unit and the replay unit. A `prompt` op carries BOTH the intent and
// the primitive ops it materialized: history scrub replays the materialized
// primitives (deterministic, zero model calls) while rebase MAY re-invoke the
// prompt against a new base (semantic replay, non-deterministic, usually better).

export type Operation =
  | { type: "insertNode"; parentId: string; node: LayoutNode }
  | { type: "removeNode"; nodeId: string }
  | { type: "moveNode"; nodeId: string; newParentId: string; newOrder: string }
  | { type: "setProps"; nodeId: string; patch: Record<string, unknown> }
  | { type: "bindProvider"; nodeId: string; opaqueHandle: string; priority?: "P0" | "P1" | "P2" }
  | { type: "remapProvider"; opaqueHandle: string; spec: ProviderSpec }
  | { type: "prompt"; text: string; scopeNodeIds?: string[]; materialized: Operation[] };

export const Operation: z.ZodType<Operation> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("insertNode"), parentId: NodeId, node: LayoutNode }),
    z.object({ type: z.literal("removeNode"), nodeId: NodeId }),
    z.object({
      type: z.literal("moveNode"),
      nodeId: NodeId,
      newParentId: NodeId,
      newOrder: OrderKey,
    }),
    z.object({ type: z.literal("setProps"), nodeId: NodeId, patch: z.record(z.unknown()) }),
    z.object({
      type: z.literal("bindProvider"),
      nodeId: NodeId,
      opaqueHandle: z.string(),
      priority: z.enum(["P0", "P1", "P2"]).optional(),
    }),
    z.object({ type: z.literal("remapProvider"), opaqueHandle: z.string(), spec: ProviderSpec }),
    z.object({
      type: z.literal("prompt"),
      text: z.string(),
      scopeNodeIds: z.array(NodeId).optional(),
      materialized: z.array(Operation),
    }),
  ])
) as z.ZodType<Operation>;

export type OpResult<T> = { ok: true; value: T } | { ok: false; error: string };

// ── LexoRank fractional indexing ─────────────────────────────────────────────
// Keys are strings over a monotonic base-62 alphabet (ASCII '0'<…'9'<'A'<…'Z'<'a'<…'z'
// is order-preserving over this subset), so plain lexicographic string compare on
// stored keys yields the right sibling order. `orderKeyBetween(a, b)` returns a key
// STRICTLY between a and b; null bounds mean -∞ (prepend) / +∞ (append).

const BASE = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const RADIX = BASE.length; // 62

export function orderKeyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new Error(`orderKeyBetween: lower bound "${a}" is not < upper bound "${b}"`);
  }
  let result = "";
  for (let i = 0; ; i++) {
    // Digit of each bound at position i: lower defaults to 0 (prefix is a valid
    // lower bound), upper defaults to RADIX (any digit keeps us below the prefix).
    const lo = a !== null && i < a.length ? BASE.indexOf(a[i]) : 0;
    const hi = b !== null && i < b.length ? BASE.indexOf(b[i]) : RADIX;
    if (lo + 1 < hi) {
      // Room for a digit strictly between the bounds — done in one more char.
      result += BASE[Math.floor((lo + hi) / 2)];
      return result;
    }
    // Bounds are adjacent/equal at this position: keep the lower digit and descend.
    result += BASE[lo];
  }
}

/** The order key that sorts strictly after every key in `siblings` (append). */
export function orderKeyAfterAll(siblings: { order: string }[]): string {
  const max = siblings.reduce<string | null>(
    (m, s) => (m === null || s.order > m ? s.order : m),
    null
  );
  return orderKeyBetween(max, null);
}

// ── Tree helpers (pure) ──────────────────────────────────────────────────────

function isContainer(n: LayoutNode): n is ContainerNode {
  return n.kind === "container";
}

/** Depth-first walk, parent-before-children. */
export function walk(
  root: LayoutNode,
  visit: (n: LayoutNode, parent: ContainerNode | null) => void
): void {
  const rec = (n: LayoutNode, parent: ContainerNode | null) => {
    visit(n, parent);
    if (isContainer(n)) for (const c of n.children) rec(c, n);
  };
  rec(root, null);
}

export function findNode(root: LayoutNode, id: string): LayoutNode | undefined {
  let found: LayoutNode | undefined;
  walk(root, (n) => {
    if (n.id === id) found = n;
  });
  return found;
}

/** Structural clone that keeps children sorted by `order` at every level. */
function normalize(node: LayoutNode): LayoutNode {
  if (!isContainer(node)) return { ...node, props: { ...node.props } };
  const children = [...node.children]
    .map(normalize)
    .sort((x, y) => (x.order < y.order ? -1 : x.order > y.order ? 1 : 0));
  return { ...node, children };
}

/** Replace/insert/remove within an immutable tree via a mapping over containers. */
function rebuild(
  root: LayoutNode,
  edit: (n: LayoutNode, parentId: string | null) => LayoutNode | null
): LayoutNode {
  const rec = (n: LayoutNode, parentId: string | null): LayoutNode | null => {
    const kept = edit(n, parentId);
    if (kept === null) return null;
    if (!isContainer(kept)) return kept;
    const children = kept.children
      .map((c) => rec(c, kept.id))
      .filter((c): c is LayoutNode => c !== null);
    return { ...kept, children };
  };
  const out = rec(root, null);
  if (out === null) throw new Error("rebuild removed the root node");
  return out;
}

// ── The reducer: applyOperation (pure) ───────────────────────────────────────
// Returns a NEW blueprint whose `layout`/`providers` reflect the op, with
// `parents = [base.versionHash]` and `versionHash = ""` (the server assigns the
// content address on persist). Invalid ops (missing target, duplicate id, …) are
// typed failures — the `guard$` pattern from the design, surfaced as OpResult.

function nextOf(
  base: Blueprint,
  patch: Partial<Pick<Blueprint, "layout" | "providers">>
): Blueprint {
  return {
    ...base,
    ...patch,
    versionHash: "",
    parents: base.versionHash ? [base.versionHash] : [],
  };
}

export function applyOperation(base: Blueprint, op: Operation): OpResult<Blueprint> {
  switch (op.type) {
    case "insertNode": {
      if (findNode(base.layout, op.node.id))
        return { ok: false, error: `node id "${op.node.id}" already exists` };
      const parent = findNode(base.layout, op.parentId);
      if (!parent) return { ok: false, error: `insert parent "${op.parentId}" not found` };
      if (parent.kind !== "container")
        return { ok: false, error: `parent "${op.parentId}" is not a container` };
      const layout = rebuild(base.layout, (n) =>
        n.id === op.parentId && n.kind === "container"
          ? { ...n, children: [...n.children, normalize(op.node)] }
          : n
      );
      return { ok: true, value: nextOf(base, { layout: normalize(layout) }) };
    }
    case "removeNode": {
      if (op.nodeId === base.layout.id) return { ok: false, error: "cannot remove the root node" };
      if (!findNode(base.layout, op.nodeId))
        return { ok: false, error: `node "${op.nodeId}" not found` };
      const layout = rebuild(base.layout, (n) => (n.id === op.nodeId ? null : n));
      return { ok: true, value: nextOf(base, { layout }) };
    }
    case "moveNode": {
      const moving = findNode(base.layout, op.nodeId);
      if (!moving) return { ok: false, error: `node "${op.nodeId}" not found` };
      if (op.nodeId === base.layout.id) return { ok: false, error: "cannot move the root node" };
      const dest = findNode(base.layout, op.newParentId);
      if (!dest || dest.kind !== "container")
        return { ok: false, error: `move target "${op.newParentId}" is not a container` };
      // Reparenting a node under its own descendant would sever the subtree.
      if (findNode(moving, op.newParentId))
        return { ok: false, error: "cannot move a node into its own subtree" };
      const detached: LayoutNode = { ...normalize(moving), order: op.newOrder };
      let layout = rebuild(base.layout, (n) => (n.id === op.nodeId ? null : n));
      layout = rebuild(layout, (n) =>
        n.id === op.newParentId && n.kind === "container"
          ? { ...n, children: [...n.children, detached] }
          : n
      );
      return { ok: true, value: nextOf(base, { layout: normalize(layout) }) };
    }
    case "setProps": {
      const target = findNode(base.layout, op.nodeId);
      if (!target) return { ok: false, error: `node "${op.nodeId}" not found` };
      if (target.kind !== "widget")
        return { ok: false, error: `setProps target "${op.nodeId}" is not a widget` };
      const layout = rebuild(base.layout, (n) =>
        n.id === op.nodeId && n.kind === "widget" ? { ...n, props: { ...n.props, ...op.patch } } : n
      );
      return { ok: true, value: nextOf(base, { layout }) };
    }
    case "bindProvider": {
      const target = findNode(base.layout, op.nodeId);
      if (!target) return { ok: false, error: `node "${op.nodeId}" not found` };
      if (target.kind !== "widget")
        return { ok: false, error: `bind target "${op.nodeId}" is not a widget` };
      const priority = op.priority ?? target.binding?.priority ?? "P1";
      const layout = rebuild(base.layout, (n) =>
        n.id === op.nodeId && n.kind === "widget"
          ? { ...n, binding: { opaqueHandle: op.opaqueHandle, priority } }
          : n
      );
      return { ok: true, value: nextOf(base, { layout }) };
    }
    case "remapProvider": {
      if (op.spec.opaqueHandle !== op.opaqueHandle) {
        return { ok: false, error: "remapProvider: spec.opaqueHandle must equal opaqueHandle" };
      }
      return {
        ok: true,
        value: nextOf(base, { providers: { ...base.providers, [op.opaqueHandle]: op.spec } }),
      };
    }
    case "prompt": {
      // Deterministic replay path: fold the materialized primitives. (Semantic
      // re-invocation of the prompt is a server/rebase concern, not the reducer's.)
      return foldOperations(base, op.materialized);
    }
  }
}

/**
 * Replay a sequence of operations onto a base blueprint — the engine behind
 * history scrub (replay-to-barrier) and structural rebase (replay onto a new
 * base). Purely deterministic and **zero model invocations**: re-invoking a
 * planner during a scrub would emit a different blueprint and silently rewrite
 * the history being examined, so scrub MUST be a fold, never a re-plan.
 */
export function foldOperations(genesis: Blueprint, ops: Operation[]): OpResult<Blueprint> {
  let cur = genesis;
  for (let i = 0; i < ops.length; i++) {
    const res = applyOperation(cur, ops[i]);
    if (!res.ok) return { ok: false, error: `op #${i} (${ops[i].type}): ${res.error}` };
    // Preserve the running lineage identity while replaying; the caller re-hashes.
    cur = { ...res.value, blueprintId: genesis.blueprintId };
  }
  return { ok: true, value: cur };
}

// ── §6 Three-plane merge ─────────────────────────────────────────────────────

export type MergeConflict = {
  plane: "layout" | "provider";
  kind:
    | "move/move" // same node reparented to different parents on both sides
    | "remove/edit" // removed one side, edited the other
    | "edit/edit" // node content changed differently on both sides
    | "add/add" // same id added with different content on both sides
    | "orphan" // survivor's resolved parent did not survive
    | "provider/provider" // same handle's spec changed on both sides
    | "message/message"; // one localization key given different text by each side
  ref: string; // nodeId or opaqueHandle
  detail: string;
};

interface FlatNode {
  parentId: string | null;
  order: string;
  content: string; // stableStringify of the node's own fields (no id/order/children/parentId)
}

function flatten(root: LayoutNode): Map<string, FlatNode> {
  const map = new Map<string, FlatNode>();
  walk(root, (n, parent) => {
    const own: Record<string, unknown> =
      n.kind === "container"
        ? {
            kind: n.kind,
            direction: n.direction,
            span: n.span,
            ...(n.gap !== undefined ? { gap: n.gap } : {}),
          }
        : {
            kind: n.kind,
            span: n.span,
            component: n.component,
            props: n.props,
            ...(n.binding ? { binding: n.binding } : {}),
          };
    map.set(n.id, {
      parentId: parent ? parent.id : null,
      order: n.order,
      content: stableStringify(own),
    });
  });
  return map;
}

/** Rebuild a layout tree from a flat id→{parentId,order,content} survivor map. */
function unflatten(
  survivors: Map<
    string,
    { parentId: string | null; order: string; content: string; node: LayoutNode }
  >
): OpResult<LayoutNode> {
  let rootId: string | null = null;
  const childrenOf = new Map<string, string[]>();
  for (const [id, s] of survivors) {
    if (s.parentId === null) rootId = id;
    else {
      if (!survivors.has(s.parentId)) return { ok: false, error: `node "${id}" orphaned` };
      const arr = childrenOf.get(s.parentId) ?? [];
      arr.push(id);
      childrenOf.set(s.parentId, arr);
    }
  }
  if (rootId === null) return { ok: false, error: "merged tree has no root" };
  const build = (id: string): LayoutNode => {
    const s = survivors.get(id) as { order: string; node: LayoutNode };
    const base = { ...s.node, order: s.order } as LayoutNode;
    if (base.kind !== "container") return base;
    const kids = (childrenOf.get(id) ?? [])
      .map(build)
      .sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
    return { ...base, children: kids };
  };
  return { ok: true, value: build(rootId) };
}

function threeWay<T>(
  base: T | undefined,
  ours: T,
  theirs: T,
  eq: (a: T, b: T) => boolean
): { value: T; conflict: boolean } {
  const oursChanged = base === undefined || !eq(base, ours);
  const theirsChanged = base === undefined || !eq(base, theirs);
  if (!theirsChanged) return { value: ours, conflict: false };
  if (!oursChanged) return { value: theirs, conflict: false };
  if (eq(ours, theirs)) return { value: ours, conflict: false };
  return { value: ours, conflict: true }; // ours-biased partial; caller records the conflict
}

/**
 * Three-plane merge (§6). Layout is a 3-way ordered-tree merge on stable node
 * IDs; the provider map is a keyed union by opaqueHandle with whole-spec (atomic
 * per provider) conflict — which subsumes the "no node-level DAG merge" rule,
 * since a provider's execution DAG lives inside its spec. Returns the merged
 * planes plus every conflict; an ours-biased `partial` is always returned so an
 * agent-assisted resolver has a concrete starting point.
 */
export function mergeThreePlane(
  base: Blueprint,
  ours: Blueprint,
  theirs: Blueprint
): { conflicts: MergeConflict[]; layout: LayoutNode; providers: Record<string, ProviderSpec> } {
  const conflicts: MergeConflict[] = [];

  // ---- Layout plane ----
  const fb = flatten(base.layout);
  const fo = flatten(ours.layout);
  const ft = flatten(theirs.layout);
  const oNodes = new Map<string, LayoutNode>();
  const tNodes = new Map<string, LayoutNode>();
  walk(ours.layout, (n) => oNodes.set(n.id, n));
  walk(theirs.layout, (n) => tNodes.set(n.id, n));

  const ids = new Set<string>([...fb.keys(), ...fo.keys(), ...ft.keys()]);
  const survivors = new Map<
    string,
    { parentId: string | null; order: string; content: string; node: LayoutNode }
  >();

  for (const id of ids) {
    const b = fb.get(id);
    const o = fo.get(id);
    const t = ft.get(id);

    // Presence 3-way.
    if (!b) {
      // Added on one or both sides (not in base).
      if (o && !t) survivors.set(id, { ...o, node: oNodes.get(id) as LayoutNode });
      else if (t && !o) survivors.set(id, { ...t, node: tNodes.get(id) as LayoutNode });
      else if (o && t) {
        if (o.content === t.content && o.parentId === t.parentId) {
          survivors.set(id, { ...o, node: oNodes.get(id) as LayoutNode });
        } else {
          conflicts.push({
            plane: "layout",
            kind: "add/add",
            ref: id,
            detail: "same node id added differently on both sides",
          });
          survivors.set(id, { ...o, node: oNodes.get(id) as LayoutNode });
        }
      }
      continue;
    }
    // Present in base.
    const removedO = !o;
    const removedT = !t;
    if (removedO && removedT) continue; // deleted on both
    if (removedO !== removedT) {
      const kept = removedO ? t : o;
      const editedOther = removedO
        ? !!t && (t.content !== b.content || t.parentId !== b.parentId)
        : !!o && (o.content !== b.content || o.parentId !== b.parentId);
      if (editedOther) {
        conflicts.push({
          plane: "layout",
          kind: "remove/edit",
          ref: id,
          detail: "node removed on one side and edited on the other",
        });
      }
      if (!editedOther) continue; // clean delete wins
      survivors.set(id, {
        ...(kept as FlatNode),
        node: (removedO ? tNodes : oNodes).get(id) as LayoutNode,
      });
      continue;
    }
    // Present on both sides: 3-way each dimension.
    const parent = threeWay(
      b.parentId,
      (o as FlatNode).parentId,
      (t as FlatNode).parentId,
      (x, y) => x === y
    );
    if (parent.conflict) {
      conflicts.push({
        plane: "layout",
        kind: "move/move",
        ref: id,
        detail: "node reparented to different parents on both sides",
      });
    }
    const order = threeWay(
      b.order,
      (o as FlatNode).order,
      (t as FlatNode).order,
      (x, y) => x === y
    );
    const content = threeWay(
      b.content,
      (o as FlatNode).content,
      (t as FlatNode).content,
      (x, y) => x === y
    );
    if (content.conflict) {
      conflicts.push({
        plane: "layout",
        kind: "edit/edit",
        ref: id,
        detail: "node content edited differently on both sides",
      });
    }
    // Pick the winning node object by whichever side supplied the winning content.
    const winnerNode = content.value === (o as FlatNode).content ? oNodes.get(id) : tNodes.get(id);
    survivors.set(id, {
      parentId: parent.value,
      order: order.value,
      content: content.value,
      node: winnerNode as LayoutNode,
    });
  }

  const rebuilt = unflatten(survivors);
  let layout: LayoutNode;
  if (rebuilt.ok) {
    layout = rebuilt.value;
  } else {
    // A survivor's resolved parent did not survive — surface as an orphan conflict
    // and fall back to ours' layout so `partial` stays renderable.
    conflicts.push({ plane: "layout", kind: "orphan", ref: "", detail: rebuilt.error });
    layout = ours.layout;
  }

  // ---- Provider plane (atomic per handle; DAG lives inside the spec) ----
  const providers: Record<string, ProviderSpec> = {};
  const handles = new Set<string>([
    ...Object.keys(base.providers),
    ...Object.keys(ours.providers),
    ...Object.keys(theirs.providers),
  ]);
  for (const h of handles) {
    const b = base.providers[h];
    const o = ours.providers[h];
    const t = theirs.providers[h];
    if (!o && !t) continue;
    if (o && !t) {
      // Present ours only: added by us, or deleted by them. If base had it and
      // theirs deleted while ours left unchanged, honour the delete.
      if (b && stableStringify(b) === stableStringify(o)) continue;
      providers[h] = o;
      continue;
    }
    if (t && !o) {
      if (b && stableStringify(b) === stableStringify(t)) continue;
      providers[h] = t;
      continue;
    }
    const merged = threeWay(
      b ? stableStringify(b) : undefined,
      stableStringify(o),
      stableStringify(t),
      (x, y) => x === y
    );
    if (merged.conflict) {
      conflicts.push({
        plane: "provider",
        kind: "provider/provider",
        ref: h,
        detail: "same handle's provider spec changed on both sides",
      });
    }
    providers[h] = merged.value === stableStringify(o) ? (o as ProviderSpec) : (t as ProviderSpec);
  }

  // A localization conflict every plane above merges cleanly: two branches give
  // the SAME KEY different text from DIFFERENT nodes. No ids collide, no file is
  // touched, and the result is a blueprint where one key means two things —
  // which surfaces later as whichever string is translated first winning, and
  // the other silently rendering someone else's words (PRD §37).
  for (const conflict of localizationMergeConflicts(ours.layout, theirs.layout, layout)) {
    conflicts.push({
      plane: "layout",
      kind: "message/message",
      ref: conflict.key,
      detail: describeLocalizationConflict(conflict),
    });
  }

  return { conflicts, layout, providers };
}
