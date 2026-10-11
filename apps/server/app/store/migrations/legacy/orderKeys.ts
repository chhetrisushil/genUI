// apps/server/app/store/migrations/legacy/orderKeys.ts
// FROZEN (6.3 E1): the order-key remap the A1/A3 conversion used, moved out of `authoring/orderKeys.ts`
// (whose runtime half - the author salt and `saltClientOrder` - stays). Never extend.
import { orderKeyBetween } from "@loom-ui/core";
import { isValidOrderKey } from "../../../authoring/orderKeys";
import type { LegacyLayoutNode, LegacyOperation } from "./model";

// ── Order-key remap (plan Part 4.5) ──────────────────────────────────────────
// loom-ui's `OrderKey` is base-62 only (`/^[0-9A-Za-z]+$/`); genUI's was `z.string().min(1)`, so a
// key written by a direct API caller (`moveNode.newOrder`) may fail it. genUI itself only mints
// base-62 keys, so the expected count of invalid keys in practice is 0.
//
// The remap is computed PER FAMILY over the set S of every distinct key in snapshots AND ops, so
// one injective, strictly order-preserving map is applied to both. A valid key maps to itself.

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
export function layoutOrderKeys(
  root: LegacyLayoutNode,
  into: Set<string> = new Set()
): Set<string> {
  const stack: LegacyLayoutNode[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    into.add(n.order);
    if (n.kind === "container") for (const c of n.children) stack.push(c);
  }
  return into;
}

/** Every order key an operation carries: `insertNode.node` subtree, `moveNode.newOrder`, nested `prompt.materialized`. */
export function operationOrderKeys(
  op: LegacyOperation,
  into: Set<string> = new Set()
): Set<string> {
  const stack: LegacyOperation[] = [op];
  for (let o = stack.pop(); o !== undefined; o = stack.pop()) {
    if (o.type === "insertNode") layoutOrderKeys(o.node, into);
    else if (o.type === "moveNode") into.add(o.newOrder);
    else if (o.type === "prompt") for (const m of o.materialized) stack.push(m);
  }
  return into;
}
