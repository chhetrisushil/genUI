/**
 * Conversational refinement (GenUI Authoring Platform §3.4 / Phase 3). A natural-
 * language instruction becomes a set of high-level EDIT INTENTS (easy for a model
 * to emit and validate), which this module materializes DETERMINISTICALLY into the
 * primitive `Operation`s the reducer understands. The edits are applied as a
 * single `prompt` operation carrying BOTH the intent text AND the materialized
 * primitives — so history scrub replays the primitives with zero model calls,
 * while rebase may re-invoke the prompt against a new base (design §3.4).
 *
 * Materialization folds each intent through `applyOperation` on a working copy, so
 * ids and LexoRank order keys are minted against the CURRENT tree (including edits
 * applied earlier in the same turn) and every intent is validated before we commit.
 */
import { z } from "zod";
import {
  type Blueprint,
  type LayoutNode,
  type OpResult,
  type Operation,
  applyOperation,
  orderKeyAfterAll,
  walk,
} from "./blueprint.js";
import { INGEST_COMPONENTS, type IngestComponent } from "./ingest.js";

// ── Edit-intent DSL (what the model emits) ───────────────────────────────────

export type EditIntent =
  | {
      op: "add";
      parent: string;
      component: string;
      title?: string;
      role?: "what" | "why";
      span?: number;
    }
  | { op: "addContainer"; parent: string; direction: "row" | "column" | "grid"; span?: number }
  | { op: "remove"; node: string }
  | { op: "setTitle"; node: string; title: string }
  | { op: "move"; node: string; parent: string };

export const EditIntentSchema: z.ZodType<EditIntent> = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    parent: z.string(),
    component: z.string(),
    title: z.string().optional(),
    role: z.enum(["what", "why"]).optional(),
    span: z.number().int().min(1).max(12).optional(),
  }),
  z.object({
    op: z.literal("addContainer"),
    parent: z.string(),
    direction: z.enum(["row", "column", "grid"]),
    span: z.number().int().min(1).max(12).optional(),
  }),
  z.object({ op: z.literal("remove"), node: z.string() }),
  z.object({ op: z.literal("setTitle"), node: z.string(), title: z.string() }),
  z.object({ op: z.literal("move"), node: z.string(), parent: z.string() }),
]) as z.ZodType<EditIntent>;

export const RefinePlanSchema = z.object({
  summary: z.string(),
  edits: z.array(EditIntentSchema),
});
export type RefinePlan = z.infer<typeof RefinePlanSchema>;

// ── Materialization (pure) ───────────────────────────────────────────────────

function collectIds(node: LayoutNode, into: Set<string>): void {
  walk(node, (n) => into.add(n.id));
}

/** Next unused id of the form r<base36>. Deterministic given the used set. */
function freshId(used: Set<string>): string {
  let n = used.size;
  let id = `r${n.toString(36)}`;
  while (used.has(id)) {
    n++;
    id = `r${n.toString(36)}`;
  }
  used.add(id);
  return id;
}

function childrenOf(root: LayoutNode, parentId: string): LayoutNode[] | undefined {
  let found: LayoutNode[] | undefined;
  walk(root, (n) => {
    if (n.id === parentId && n.kind === "container") found = n.children;
  });
  return found;
}

/** Turn one intent into 1+ primitive Operations against the current tree `cur`. */
function toPrimitives(edit: EditIntent, cur: Blueprint, used: Set<string>): OpResult<Operation[]> {
  switch (edit.op) {
    case "add": {
      const siblings = childrenOf(cur.layout, edit.parent);
      if (siblings === undefined)
        return { ok: false, error: `add: "${edit.parent}" is not a container` };
      const component = (
        INGEST_COMPONENTS.includes(edit.component as IngestComponent)
          ? edit.component
          : "metric_card"
      ) as string;
      const node: LayoutNode = {
        id: freshId(used),
        order: orderKeyAfterAll(siblings),
        kind: "widget",
        span: edit.span ?? 6,
        component: { name: component, version: "1.0.0" },
        props: {
          ...(edit.title ? { title: edit.title } : {}),
          ...(edit.role ? { role: edit.role } : {}),
        },
      };
      return { ok: true, value: [{ type: "insertNode", parentId: edit.parent, node }] };
    }
    case "addContainer": {
      const siblings = childrenOf(cur.layout, edit.parent);
      if (siblings === undefined)
        return { ok: false, error: `addContainer: "${edit.parent}" is not a container` };
      const node: LayoutNode = {
        id: freshId(used),
        order: orderKeyAfterAll(siblings),
        kind: "container",
        direction: edit.direction,
        span: edit.span ?? 12,
        children: [],
      };
      return { ok: true, value: [{ type: "insertNode", parentId: edit.parent, node }] };
    }
    case "remove":
      return { ok: true, value: [{ type: "removeNode", nodeId: edit.node }] };
    case "setTitle":
      return {
        ok: true,
        value: [{ type: "setProps", nodeId: edit.node, patch: { title: edit.title } }],
      };
    case "move": {
      const siblings = childrenOf(cur.layout, edit.parent);
      if (siblings === undefined)
        return { ok: false, error: `move: "${edit.parent}" is not a container` };
      return {
        ok: true,
        value: [
          {
            type: "moveNode",
            nodeId: edit.node,
            newParentId: edit.parent,
            newOrder: orderKeyAfterAll(siblings),
          },
        ],
      };
    }
  }
}

/**
 * Materialize edit intents into validated primitive operations. Folds each intent
 * through the reducer so order keys reflect earlier edits in the same turn and any
 * invalid intent (missing node, wrong parent kind, …) fails the whole turn with a
 * typed error — the model then retries against that message.
 */
export function materializeEdits(base: Blueprint, edits: EditIntent[]): OpResult<Operation[]> {
  if (edits.length === 0) return { ok: false, error: "no edits produced" };
  const used = new Set<string>();
  collectIds(base.layout, used);
  let cur = base;
  const ops: Operation[] = [];
  for (let i = 0; i < edits.length; i++) {
    const primitives = toPrimitives(edits[i], cur, used);
    if (!primitives.ok)
      return { ok: false, error: `edit #${i} (${edits[i].op}): ${primitives.error}` };
    for (const p of primitives.value) {
      const res = applyOperation(cur, p);
      if (!res.ok) return { ok: false, error: `edit #${i} (${edits[i].op}): ${res.error}` };
      cur = { ...res.value, blueprintId: base.blueprintId };
      ops.push(p);
    }
  }
  return { ok: true, value: ops };
}

/**
 * A compact textual view of a blueprint's layout for the refine prompt: the tree
 * with node ids, kinds, component types, titles, and binding state. Keeps the
 * model grounded in the exact node ids it must target — without dumping providers.
 */
export function describeLayout(bp: Blueprint): string {
  const lines: string[] = [];
  const rec = (n: LayoutNode, depth: number) => {
    const pad = "  ".repeat(depth);
    if (n.kind === "container") {
      lines.push(`${pad}- ${n.id} [container ${n.direction} span=${n.span}]`);
      for (const c of n.children) rec(c, depth + 1);
    } else {
      const title = (n.props.title as string) ?? "";
      const bound = n.binding ? ` bound=${n.binding.opaqueHandle}` : " unbound";
      lines.push(
        `${pad}- ${n.id} [${n.component.name} span=${n.span}]${title ? ` "${title}"` : ""}${bound}`
      );
    }
  };
  rec(bp.layout, 0);
  return lines.join("\n");
}
