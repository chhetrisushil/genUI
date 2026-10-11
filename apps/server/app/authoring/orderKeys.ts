// apps/server/app/authoring/orderKeys.ts
import type { LayoutNode, Operation } from "@genui/shared";
import {
  type Experience,
  type Operation as ExperienceOperation,
  findNode,
  isContainer,
  orderKeyBetween,
} from "@loom-ui/core";

// ── Order-key remap (plan Part 4.5) ──────────────────────────────────────────
// loom-ui's `OrderKey` is base-62 only (`/^[0-9A-Za-z]+$/`); genUI's was `z.string().min(1)`, so a
// key written by a direct API caller (`moveNode.newOrder`) may fail it. genUI itself only mints
// base-62 keys, so the expected count of invalid keys in practice is 0.
//
// The remap is computed PER FAMILY over the set S of every distinct key in snapshots AND ops, so
// one injective, strictly order-preserving map is applied to both. A valid key maps to itself.

/**
 * The salt every order key the SERVER mints is minted with: the author (loom-ui U4: two authors
 * minting into the same gap never collide). One definition for ingest, refine and the service.
 */
export const orderSaltFor = (authorId: string): { salt: string } => ({ salt: authorId });

const VALID = /^[0-9A-Za-z]+$/;
export const isValidOrderKey = (k: string): boolean => VALID.test(k);

export interface OrderKeyRemap {
  /** Only the keys that CHANGED (invalid → new). Valid keys are not listed. */
  readonly map: ReadonlyMap<string, string>;
  /** Keys for which no representable replacement exists (e.g. one that must sort below "0"). */
  readonly unrepresentable: readonly string[];
}

/**
 * The order-preserving remap of the invalid keys in `keys`. Walks the distinct keys ascending (JS
 * string compare); an invalid key `b` becomes `orderKeyBetween(prevNew, nextValid)` where `prevNew`
 * is the NEW key of its predecessor and `nextValid` the next VALID key. Every result is verified
 * (strictly between its neighbours, valid); a key that cannot be represented is reported and the
 * remap is returned EMPTY, because a partial remap would break the order of what it left out.
 */
export function buildOrderKeyRemap(keys: Iterable<string>): OrderKeyRemap {
  const sorted = [...new Set(keys)].sort();
  const nextValid: (string | null)[] = new Array(sorted.length).fill(null);
  let upcoming: string | null = null;
  for (let i = sorted.length - 1; i >= 0; i--) {
    nextValid[i] = upcoming;
    if (isValidOrderKey(sorted[i] as string)) upcoming = sorted[i] as string;
  }
  const map = new Map<string, string>();
  const unrepresentable: string[] = [];
  let prevNew: string | null = null;
  for (let i = 0; i < sorted.length; i++) {
    const k = sorted[i] as string;
    if (isValidOrderKey(k)) {
      prevNew = k;
      continue;
    }
    const upper = nextValid[i] ?? null;
    let fresh: string | undefined;
    try {
      fresh = orderKeyBetween(prevNew, upper);
    } catch {
      fresh = undefined;
    }
    const ok =
      fresh !== undefined &&
      isValidOrderKey(fresh) &&
      (prevNew === null || fresh > prevNew) &&
      (upper === null || fresh < upper);
    if (!ok) {
      unrepresentable.push(k);
      continue;
    }
    map.set(k, fresh as string);
    prevNew = fresh as string;
  }
  return unrepresentable.length > 0
    ? { map: new Map(), unrepresentable }
    : { map, unrepresentable };
}

/** Every order key a layout tree carries (iterative: a stored tree may be deep). */
export function layoutOrderKeys(root: LayoutNode, into: Set<string> = new Set()): Set<string> {
  const stack: LayoutNode[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    into.add(n.order);
    if (n.kind === "container") for (const c of n.children) stack.push(c);
  }
  return into;
}

/** Every order key an operation carries: `insertNode.node` subtree, `moveNode.newOrder`, nested `prompt.materialized`. */
export function operationOrderKeys(op: Operation, into: Set<string> = new Set()): Set<string> {
  const stack: Operation[] = [op];
  for (let o = stack.pop(); o !== undefined; o = stack.pop()) {
    if (o.type === "insertNode") layoutOrderKeys(o.node, into);
    else if (o.type === "moveNode") into.add(o.newOrder);
    else if (o.type === "prompt") for (const m of o.materialized) stack.push(m);
  }
  return into;
}

// ── Salting a client's order key ─────────────────────────────────────────────
// The client mints UNSALTED keys (`orderKeyAfterAll(siblings)`), so two owners appending from the
// same siblings (after a fork or merge) would mint IDENTICAL keys, which become tied siblings. The
// server is authoritative: for a client `insertNode` / `moveNode` it keeps the client's key only as
// a POSITION hint (between the siblings it falls among in the base version) and re-mints the key
// author-salted between those two neighbours.

type SiblingKeys = readonly { id: string; order: string }[];

/**
 * An author-salted key at the position `hint` names among `siblings`: strictly after the greatest
 * sibling key <= hint and strictly before the least sibling key > hint. Returns `hint` UNCHANGED
 * when no representable key lies strictly between the two (the verified fallback), so the position
 * the client asked for is never lost.
 */
export function saltedKeyAt(hint: string, siblings: SiblingKeys, author: string): string {
  let prev: string | null = null;
  let next: string | null = null;
  for (const s of siblings) {
    if (s.order <= hint) {
      if (prev === null || s.order > prev) prev = s.order;
    } else if (next === null || s.order < next) next = s.order;
  }
  let fresh: string;
  try {
    fresh = orderKeyBetween(prev, next, orderSaltFor(author));
  } catch {
    return hint;
  }
  const ok =
    isValidOrderKey(fresh) && (prev === null || fresh > prev) && (next === null || fresh < next);
  return ok ? fresh : hint;
}

/**
 * `op` with its top-level order key re-minted author-salted (insertNode.node.order,
 * moveNode.newOrder) against the siblings of the destination parent in `base`. Any other op, or a
 * destination that is not a container in `base`, is returned as is (the reducer reports it).
 */
export function saltClientOrder(
  op: ExperienceOperation,
  base: Experience,
  author: string
): ExperienceOperation {
  if (op.type !== "insertNode" && op.type !== "moveNode") return op;
  const parentId = op.type === "insertNode" ? op.parentId : op.newParentId;
  const parent = findNode(base.root, parentId);
  if (parent === undefined || !isContainer(parent)) return op;
  if (op.type === "insertNode") {
    return {
      ...op,
      node: { ...op.node, order: saltedKeyAt(op.node.order, parent.children, author) },
    };
  }
  const others = parent.children.filter((c) => c.id !== op.nodeId);
  return { ...op, newOrder: saltedKeyAt(op.newOrder, others, author) };
}
