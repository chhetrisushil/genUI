import type { ExperienceNode, Finding, LocalizedText, SemanticNode } from "@loom-ui/core";
import { isValidOrderKey } from "../../../authoring/orderKeys";
import { messageToText } from "../../../authoring/text";
import { TYPE_VERSION } from "../../../experience/catalog";
// apps/server/app/store/migrations/legacy/nodes.ts
// FROZEN (6.3 E1): the A1 node converter, moved out of `authoring/`. Never extend.
import type { LegacyLayoutNode } from "./model";

// ── LayoutNode → ExperienceNode (shared by a snapshot's tree and an op's `insertNode` subtree) ──
// Renames: widget → semantic, component{name,version} → type/typeVersion, binding.opaqueHandle →
// binding.handle. `props.title` is the node's LABEL (a MessageLike → LocalizedText, spec §4.4);
// every other prop is carried verbatim. NOTHING is dropped: a prop outside the type's allow-list
// is kept AND reported (`undeclared-prop`, error) so an approved version carrying one is
// quarantined by the caller rather than silently losing it.

export interface DroppedParams {
  nodeId: string;
  where: string;
  params: Record<string, unknown>;
}

/** What the type's entry allows: its props, and which of them are display text. */
export interface TypeInfo {
  props: ReadonlySet<string>;
  textProps: ReadonlySet<string>;
}

export interface NodeEnv {
  /** type name → its catalogue entry's allow-list (undefined entry ⇒ `unknown-type`). */
  types: ReadonlyMap<string, TypeInfo>;
  /** The family's order-key remap (only the keys that changed). */
  orderKeys?: ReadonlyMap<string, string>;
  acceptParamLoss: boolean;
  findings: Finding[];
  dropped: DroppedParams[];
}

export const err = (code: string, message: string, nodeId?: string): Finding => ({
  code,
  severity: "error",
  message,
  ...(nodeId !== undefined && { nodeId }),
});

export function mapOrderKey(order: string, env: NodeEnv, nodeId: string): string {
  const mapped = env.orderKeys?.get(order);
  if (mapped !== undefined) return mapped;
  if (!isValidOrderKey(order))
    env.findings.push(
      err(
        "order-key-invalid",
        `node "${nodeId}": order key ${JSON.stringify(order)} is not base-62 and has no remap`,
        nodeId
      )
    );
  return order;
}

/** The label and remaining props of a widget's `props` (or of a `setProps` patch). */
export function convertProps(
  nodeId: string,
  type: string,
  props: Readonly<Record<string, unknown>>,
  env: NodeEnv
): { label?: LocalizedText; props: Record<string, unknown> } {
  const info = env.types.get(type);
  const out: Record<string, unknown> = {};
  let label: LocalizedText | undefined;
  const text = (key: string, v: unknown): LocalizedText | undefined => {
    const m = messageToText(v, env.acceptParamLoss);
    if (!m.ok) {
      env.findings.push(err(m.code, `node "${nodeId}": prop "${key}": ${m.reason}`, nodeId));
      return undefined;
    }
    if (m.droppedParams !== undefined) {
      env.dropped.push({ nodeId, where: `prop "${key}"`, params: m.droppedParams });
      env.findings.push({
        code: "message-params-dropped",
        severity: "warn",
        message: `node "${nodeId}": the params of prop "${key}" were dropped (accepted loss)`,
        nodeId,
      });
    }
    return m.text;
  };
  for (const [key, v] of Object.entries(props)) {
    if (key === "title") {
      const t = text(key, v);
      if (t !== undefined) {
        label = t;
        continue;
      }
      out[key] = v; // kept (and reported): an unreadable title is not silently dropped
      continue;
    }
    if (info !== undefined && !info.props.has(key))
      env.findings.push(
        err("undeclared-prop", `node "${nodeId}": prop "${key}" is not a prop of ${type}`, nodeId)
      );
    if (info?.textProps.has(key)) {
      const t = text(key, v);
      out[key] = t ?? v;
      continue;
    }
    out[key] = v;
  }
  return { ...(label !== undefined && { label }), props: out };
}

/**
 * Tied sibling order keys. loom-ui renders siblings by (order, id); the old preview rendered the
 * stored array order. Where a tie's array order is not id order the two disagree, so the render
 * order would change and an approval would carry onto a layout the approver never saw. The
 * converter does not re-key (the family remap is keyed by KEY, and ops address keys); it fails
 * closed with `tied-order-reorders` instead. Siblings stored out of KEY order (no tie) disagree
 * the same way and fail closed with `sibling-order-reorders` — the old fold key-sorts, so only a
 * hand-built blueprint has that shape.
 */
function checkTiedOrder(n: Extract<LegacyLayoutNode, { kind: "container" }>, env: NodeEnv): void {
  let prev: { key: string; id: string } | undefined;
  for (const c of n.children) {
    const key = env.orderKeys?.get(c.order) ?? c.order;
    if (prev !== undefined && (key < prev.key || (key === prev.key && c.id < prev.id))) {
      const tied = key === prev.key;
      env.findings.push(
        err(
          tied ? "tied-order-reorders" : "sibling-order-reorders",
          tied
            ? `container "${n.id}": siblings "${prev.id}" and "${c.id}" share order key ${JSON.stringify(c.order)} and are stored out of id order; loom-ui renders ties by id, so the render order would change`
            : `container "${n.id}": sibling "${c.id}" is stored after "${prev.id}" but has a lower order key; loom-ui renders by order key, so the render order would change`,
          n.id
        )
      );
      return;
    }
    prev = { key, id: c.id };
  }
}

export function convertNode(n: LegacyLayoutNode, env: NodeEnv): ExperienceNode {
  const order = mapOrderKey(n.order, env, n.id);
  if (n.kind === "container") {
    checkTiedOrder(n, env);
    return {
      id: n.id,
      order,
      kind: "container",
      direction: n.direction,
      span: n.span,
      ...(n.gap !== undefined && { gap: n.gap }),
      children: n.children.map((c) => convertNode(c, env)),
    };
  }
  if (!env.types.has(n.component.name))
    env.findings.push(
      err(
        "unknown-type",
        `node "${n.id}" has type "${n.component.name}", which is not in the owner's catalogue`,
        n.id
      )
    );
  else if (n.component.version !== TYPE_VERSION)
    env.findings.push(
      err(
        "unknown-type-version",
        `node "${n.id}": ${n.component.name}@${n.component.version} is not in the catalogue (only ${TYPE_VERSION})`,
        n.id
      )
    );
  const { label, props } = convertProps(n.id, n.component.name, n.props, env);
  const node: SemanticNode = {
    id: n.id,
    order,
    kind: "semantic",
    type: n.component.name,
    typeVersion: n.component.version,
    span: n.span,
    ...(label !== undefined && { label }),
    props,
    ...(n.binding !== undefined && {
      binding: { handle: n.binding.opaqueHandle, priority: n.binding.priority },
    }),
  };
  return node;
}
