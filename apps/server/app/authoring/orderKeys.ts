// apps/server/app/authoring/orderKeys.ts
import {
  type Experience,
  type Operation as ExperienceOperation,
  findNode,
  isContainer,
  orderKeyBetween,
} from "@loomwork/ui-core";

/**
 * The salt every order key the SERVER mints is minted with: the author (loom-ui U4: two authors
 * minting into the same gap never collide). One definition for ingest, refine and the service.
 */
export const orderSaltFor = (authorId: string): { salt: string } => ({ salt: authorId });

const VALID = /^[0-9A-Za-z]+$/;
export const isValidOrderKey = (k: string): boolean => VALID.test(k);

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
