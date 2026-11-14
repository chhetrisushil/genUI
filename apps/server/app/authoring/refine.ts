// apps/server/app/authoring/refine.ts
import { type EditIntent, INGEST_COMPONENTS, type IngestComponent } from "@genui/shared";
import {
  type ContainerNode,
  type Experience,
  type ExperienceNode,
  type Finding,
  type Operation,
  type SemanticNode,
  apply,
  findNode,
  isContainer,
  orderKeyAfterAll,
  walk,
} from "@loomwork/ui-core";
import { TYPE_VERSION } from "../experience/catalog";
import { orderSaltFor } from "./orderKeys";

// ── Conversational refinement over loom-ui ops (slice 6.2 / A4b, user ruling U2) ──
// The durable `refine-blueprint` flow and its edit-intent DSL are unchanged: the model turns a
// natural-language instruction into high-level EDIT INTENTS, and this module materialises them
// DETERMINISTICALLY into loom-ui `Operation`s (the old `materializeEdits` over the authoring
// Blueprint, ported). Each intent is folded through loom-ui's `apply` on a working copy, so ids and
// order keys are minted against the CURRENT tree (earlier edits of the same turn included) and an
// invalid intent fails the whole turn with the exact reason the model is retried with. The result
// is landed as ONE `prompt` operation (`landRefinement`), so scrub replays the primitives with zero
// model calls. Order keys are SALTED by the author (loom-ui U4).

export type Materialized = { ok: true; value: Operation[] } | { ok: false; error: string };

const used = (exp: Experience): Set<string> => {
  const ids = new Set<string>();
  walk(exp.root, (n) => ids.add(n.id));
  return ids;
};

/** Next unused id of the form r<base36>. Deterministic given the used set. */
function freshId(ids: Set<string>): string {
  let n = ids.size;
  let id = `r${n.toString(36)}`;
  while (ids.has(id)) {
    n++;
    id = `r${n.toString(36)}`;
  }
  ids.add(id);
  return id;
}

const childrenOf = (exp: Experience, parentId: string): ExperienceNode[] | undefined => {
  const node = findNode(exp.root, parentId);
  return node !== undefined && isContainer(node) ? node.children : undefined;
};

const textLabel = (text: string) => ({ key: text, fallback: text });

const findingText = (f: Finding): string => f.message;

/** Turn one intent into 1+ primitive Operations against the current tree `cur`. */
function toPrimitives(
  edit: EditIntent,
  cur: Experience,
  ids: Set<string>,
  salt: { salt: string }
): Materialized {
  switch (edit.op) {
    case "add": {
      const siblings = childrenOf(cur, edit.parent);
      if (siblings === undefined)
        return { ok: false, error: `add: "${edit.parent}" is not a container` };
      const type = (
        INGEST_COMPONENTS.includes(edit.component as IngestComponent)
          ? edit.component
          : "metric_card"
      ) as string;
      const node: SemanticNode = {
        id: freshId(ids),
        order: orderKeyAfterAll(siblings, salt),
        kind: "semantic",
        type,
        typeVersion: TYPE_VERSION,
        span: edit.span ?? 6,
        ...(edit.title ? { label: textLabel(edit.title) } : {}),
        props: edit.role ? { role: edit.role } : {},
      };
      return { ok: true, value: [{ type: "insertNode", parentId: edit.parent, node }] };
    }
    case "addContainer": {
      const siblings = childrenOf(cur, edit.parent);
      if (siblings === undefined)
        return { ok: false, error: `addContainer: "${edit.parent}" is not a container` };
      const node: ContainerNode = {
        id: freshId(ids),
        order: orderKeyAfterAll(siblings, salt),
        kind: "container",
        direction: edit.direction,
        span: edit.span ?? 12,
        children: [],
      };
      return { ok: true, value: [{ type: "insertNode", parentId: edit.parent, node }] };
    }
    case "remove":
      return { ok: true, value: [{ type: "removeNode", nodeId: edit.node }] };
    case "setTitle": {
      const target = findNode(cur.root, edit.node);
      if (target === undefined)
        return { ok: false, error: `setTitle: node "${edit.node}" not found` };
      // A semantic node is titled by its LABEL, a container by its section TITLE.
      return {
        ok: true,
        value: [
          isContainer(target)
            ? { type: "setTitle", nodeId: edit.node, title: textLabel(edit.title) }
            : { type: "setLabel", nodeId: edit.node, label: textLabel(edit.title) },
        ],
      };
    }
    case "move": {
      const siblings = childrenOf(cur, edit.parent);
      if (siblings === undefined)
        return { ok: false, error: `move: "${edit.parent}" is not a container` };
      return {
        ok: true,
        value: [
          {
            type: "moveNode",
            nodeId: edit.node,
            newParentId: edit.parent,
            newOrder: orderKeyAfterAll(siblings, salt),
          },
        ],
      };
    }
  }
}

/**
 * Materialise edit intents into validated loom-ui operations against `base`. `author` salts the
 * order keys. An invalid intent (missing node, wrong parent kind, …) fails the whole turn.
 */
export function materializeExperienceEdits(
  base: Experience,
  edits: EditIntent[],
  author: string
): Materialized {
  if (edits.length === 0) return { ok: false, error: "no edits produced" };
  const ids = used(base);
  const salt = orderSaltFor(author);
  let cur = base;
  const ops: Operation[] = [];
  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i] as EditIntent;
    const primitives = toPrimitives(edit, cur, ids, salt);
    if (!primitives.ok) return { ok: false, error: `edit #${i} (${edit.op}): ${primitives.error}` };
    for (const p of primitives.value) {
      const res = apply(cur, p);
      if (!res.ok)
        return { ok: false, error: `edit #${i} (${edit.op}): ${findingText(res.finding)}` };
      cur = res.value;
      ops.push(p);
    }
  }
  return { ok: true, value: ops };
}

/**
 * A compact textual view of an Experience for the refine prompt: the tree with node ids, kinds,
 * types, labels and binding state. Keeps the model grounded in the exact node ids it must target —
 * without dumping providers (a bound node shows its opaque handle, as before).
 */
export function describeExperience(exp: Experience): string {
  const lines: string[] = [];
  const rec = (n: ExperienceNode, depth: number): void => {
    const pad = "  ".repeat(depth);
    if (isContainer(n)) {
      lines.push(`${pad}- ${n.id} [container ${n.direction} span=${n.span}]`);
      for (const c of n.children) rec(c, depth + 1);
    } else {
      const title = n.label?.fallback ?? "";
      const bound = n.binding ? ` bound=${n.binding.handle}` : " unbound";
      lines.push(`${pad}- ${n.id} [${n.type} span=${n.span}]${title ? ` "${title}"` : ""}${bound}`);
    }
  };
  rec(exp.root, 0);
  return lines.join("\n");
}
