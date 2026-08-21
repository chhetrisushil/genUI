import { type MessageLike, isLocalizedValue, keyOf, messageOf } from "@genui/i18n";
import { type LayoutNode, walk } from "./blueprint.js";

// ── The localization conflict a three-plane merge cannot see ─────────────────
//
// PRD §36–37. Most of what those sections ask for already falls out of the merge
// genUI has:
//
//   two branches adding DIFFERENT keys        different nodes, both survive
//   the same node's title edited on both      an edit/edit conflict already
//   two branches editing one locale FILE      git's conflict, in git's format
//
// One case is invisible to all three, and it is the one §37 names: two branches
// give the SAME KEY different text, from different nodes. Nothing collides —
// the nodes have different ids, the files are untouched, every plane merges
// cleanly — and the result is a blueprint where one key means two things.
//
// It surfaces later as whichever string gets translated first winning, and the
// other silently rendering someone else's words in every language but English.
// The presubmit gate catches it eventually, but "eventually" is after a merge
// someone has already reviewed and after the branches are gone, which is the
// worst moment to be told two people meant different things by "Order".

export interface LocalizationMergeConflict {
  /** The key two different messages both claim. */
  key: string;
  /** The text each side gave it, and which node it came from. */
  sides: { nodeId: string; message: string; from: "ours" | "theirs" }[];
}

/** Every keyed message in a tree, by key. */
function keyedMessages(root: LayoutNode): Map<string, { nodeId: string; message: string }[]> {
  const found = new Map<string, { nodeId: string; message: string }[]>();
  walk(root, (node) => {
    if (node.kind !== "widget") return;
    const scan = (value: unknown, depth: number): void => {
      if (depth > 6) return;
      if (isLocalizedValue(value)) {
        const key = keyOf(value as MessageLike);
        if (key === undefined) return;
        const list = found.get(key) ?? [];
        list.push({ nodeId: node.id, message: messageOf(value as MessageLike) });
        found.set(key, list);
        return;
      }
      if (Array.isArray(value)) {
        for (const v of value) scan(v, depth + 1);
        return;
      }
      if (value !== null && typeof value === "object") {
        for (const v of Object.values(value as Record<string, unknown>)) scan(v, depth + 1);
      }
    };
    scan(node.props, 0);
  });
  return found;
}

/**
 * Keys that mean two different things in a merged tree.
 *
 * Compared against BOTH sides rather than only the merged result, so the report
 * can say which branch contributed which wording — the question the person
 * resolving it will ask first, and one the merged tree alone cannot answer.
 *
 * A key used twice with the SAME text is not a conflict. That is reuse, and it
 * is the behaviour keys exist to provide.
 */
export function localizationMergeConflicts(
  ours: LayoutNode,
  theirs: LayoutNode,
  merged: LayoutNode
): LocalizationMergeConflict[] {
  const inMerged = keyedMessages(merged);
  const inOurs = keyedMessages(ours);
  const inTheirs = keyedMessages(theirs);

  const conflicts: LocalizationMergeConflict[] = [];
  for (const [key, uses] of inMerged) {
    const distinct = new Set(uses.map((u) => u.message));
    if (distinct.size < 2) continue;

    const sides: LocalizationMergeConflict["sides"] = [];
    for (const use of uses) {
      const fromOurs = (inOurs.get(key) ?? []).some(
        (u) => u.nodeId === use.nodeId && u.message === use.message
      );
      const fromTheirs = (inTheirs.get(key) ?? []).some(
        (u) => u.nodeId === use.nodeId && u.message === use.message
      );
      // A use present on both sides identically is not what caused the split;
      // attributing it to one branch would send someone to the wrong diff.
      if (fromOurs && !fromTheirs) sides.push({ ...use, from: "ours" });
      else if (fromTheirs && !fromOurs) sides.push({ ...use, from: "theirs" });
    }
    if (sides.length === 0) continue;
    conflicts.push({ key, sides });
  }
  return conflicts;
}

/** A one-line description for the merge report. */
export function describeLocalizationConflict(conflict: LocalizationMergeConflict): string {
  const sides = conflict.sides.map((s) => `${s.from} says "${s.message}" (${s.nodeId})`).join(", ");
  return `key "${conflict.key}" means two different things: ${sides}`;
}
