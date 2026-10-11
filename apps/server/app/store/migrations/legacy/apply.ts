/**
 * FROZEN (6.3 E1). The legacy reducer (`applyLegacyOperation`, `foldLegacyOperations`), vendored from
 * `@genui/shared`. Its ONLY caller is `legacySeed.test-support.ts` (it builds the old-world rows the
 * migration itests convert) and the A1 proof tests. Never extend it.
 */
import {
  type LegacyBlueprint,
  type LegacyLayoutNode,
  type LegacyOpResult,
  type LegacyOperation,
  findLegacyNode,
  isLegacyContainer,
} from "./model";

/** Structural clone that keeps children sorted by `order` at every level. */
function normalizeLegacy(node: LegacyLayoutNode): LegacyLayoutNode {
  if (!isLegacyContainer(node)) return { ...node, props: { ...node.props } };
  const children = [...node.children]
    .map(normalizeLegacy)
    .sort((x, y) => (x.order < y.order ? -1 : x.order > y.order ? 1 : 0));
  return { ...node, children };
}

/** Replace/insert/remove within an immutable tree via a mapping over containers. */
function rebuildLegacy(
  root: LegacyLayoutNode,
  edit: (n: LegacyLayoutNode, parentId: string | null) => LegacyLayoutNode | null
): LegacyLayoutNode {
  const rec = (n: LegacyLayoutNode, parentId: string | null): LegacyLayoutNode | null => {
    const kept = edit(n, parentId);
    if (kept === null) return null;
    if (!isLegacyContainer(kept)) return kept;
    const children = kept.children
      .map((c) => rec(c, kept.id))
      .filter((c): c is LegacyLayoutNode => c !== null);
    return { ...kept, children };
  };
  const out = rec(root, null);
  if (out === null) throw new Error("rebuildLegacy removed the root node");
  return out;
}

// ── The reducer: applyLegacyOperation (pure) ───────────────────────────────────────
// Returns a NEW blueprint whose `layout`/`providers` reflect the op, with
// `parents = [base.versionHash]` and `versionHash = ""` (the server assigns the
// content address on persist). Invalid ops (missing target, duplicate id, …) are
// typed failures — the `guard$` pattern from the design, surfaced as LegacyOpResult.

function nextLegacy(
  base: LegacyBlueprint,
  patch: Partial<Pick<LegacyBlueprint, "layout" | "providers">>
): LegacyBlueprint {
  return {
    ...base,
    ...patch,
    versionHash: "",
    parents: base.versionHash ? [base.versionHash] : [],
  };
}

export function applyLegacyOperation(
  base: LegacyBlueprint,
  op: LegacyOperation
): LegacyOpResult<LegacyBlueprint> {
  switch (op.type) {
    case "insertNode": {
      if (findLegacyNode(base.layout, op.node.id))
        return { ok: false, error: `node id "${op.node.id}" already exists` };
      const parent = findLegacyNode(base.layout, op.parentId);
      if (!parent) return { ok: false, error: `insert parent "${op.parentId}" not found` };
      if (parent.kind !== "container")
        return { ok: false, error: `parent "${op.parentId}" is not a container` };
      const layout = rebuildLegacy(base.layout, (n) =>
        n.id === op.parentId && n.kind === "container"
          ? { ...n, children: [...n.children, normalizeLegacy(op.node)] }
          : n
      );
      return { ok: true, value: nextLegacy(base, { layout: normalizeLegacy(layout) }) };
    }
    case "removeNode": {
      if (op.nodeId === base.layout.id) return { ok: false, error: "cannot remove the root node" };
      if (!findLegacyNode(base.layout, op.nodeId))
        return { ok: false, error: `node "${op.nodeId}" not found` };
      const layout = rebuildLegacy(base.layout, (n) => (n.id === op.nodeId ? null : n));
      return { ok: true, value: nextLegacy(base, { layout }) };
    }
    case "moveNode": {
      const moving = findLegacyNode(base.layout, op.nodeId);
      if (!moving) return { ok: false, error: `node "${op.nodeId}" not found` };
      if (op.nodeId === base.layout.id) return { ok: false, error: "cannot move the root node" };
      const dest = findLegacyNode(base.layout, op.newParentId);
      if (!dest || dest.kind !== "container")
        return { ok: false, error: `move target "${op.newParentId}" is not a container` };
      // Reparenting a node under its own descendant would sever the subtree.
      if (findLegacyNode(moving, op.newParentId))
        return { ok: false, error: "cannot move a node into its own subtree" };
      const detached: LegacyLayoutNode = { ...normalizeLegacy(moving), order: op.newOrder };
      let layout = rebuildLegacy(base.layout, (n) => (n.id === op.nodeId ? null : n));
      layout = rebuildLegacy(layout, (n) =>
        n.id === op.newParentId && n.kind === "container"
          ? { ...n, children: [...n.children, detached] }
          : n
      );
      return { ok: true, value: nextLegacy(base, { layout: normalizeLegacy(layout) }) };
    }
    case "setProps": {
      const target = findLegacyNode(base.layout, op.nodeId);
      if (!target) return { ok: false, error: `node "${op.nodeId}" not found` };
      if (target.kind !== "widget")
        return { ok: false, error: `setProps target "${op.nodeId}" is not a widget` };
      const layout = rebuildLegacy(base.layout, (n) =>
        n.id === op.nodeId && n.kind === "widget" ? { ...n, props: { ...n.props, ...op.patch } } : n
      );
      return { ok: true, value: nextLegacy(base, { layout }) };
    }
    case "bindProvider": {
      const target = findLegacyNode(base.layout, op.nodeId);
      if (!target) return { ok: false, error: `node "${op.nodeId}" not found` };
      if (target.kind !== "widget")
        return { ok: false, error: `bind target "${op.nodeId}" is not a widget` };
      const priority = op.priority ?? target.binding?.priority ?? "P1";
      const layout = rebuildLegacy(base.layout, (n) =>
        n.id === op.nodeId && n.kind === "widget"
          ? { ...n, binding: { opaqueHandle: op.opaqueHandle, priority } }
          : n
      );
      return { ok: true, value: nextLegacy(base, { layout }) };
    }
    case "remapProvider": {
      if (op.spec.opaqueHandle !== op.opaqueHandle) {
        return { ok: false, error: "remapProvider: spec.opaqueHandle must equal opaqueHandle" };
      }
      return {
        ok: true,
        value: nextLegacy(base, { providers: { ...base.providers, [op.opaqueHandle]: op.spec } }),
      };
    }
    case "prompt": {
      // Deterministic replay path: fold the materialized primitives. (Semantic
      // re-invocation of the prompt is a server/rebase concern, not the reducer's.)
      return foldLegacyOperations(base, op.materialized);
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
export function foldLegacyOperations(
  genesis: LegacyBlueprint,
  ops: LegacyOperation[]
): LegacyOpResult<LegacyBlueprint> {
  let cur = genesis;
  for (let i = 0; i < ops.length; i++) {
    const res = applyLegacyOperation(cur, ops[i]);
    if (!res.ok) return { ok: false, error: `op #${i} (${ops[i].type}): ${res.error}` };
    // Preserve the running lineage identity while replaying; the caller re-hashes.
    cur = { ...res.value, blueprintId: genesis.blueprintId };
  }
  return { ok: true, value: cur };
}
