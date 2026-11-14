// apps/server/app/authoring/intent.ts
import type { Intent } from "@loomwork/ui-core";

/** The objective an authoring blueprint gets when its lineage has no title (`Intent.objective` is `min(1)`). */
export const UNTITLED_OBJECTIVE = "Untitled blueprint";

/**
 * The `intent` every authoring Experience carries (plan §1 row 5). Only the lineage TITLE survives
 * (the ingested document / prompt is not stored), so `objective = title`, `source: "user"`. The
 * intent is inside the version hash and no operation changes it.
 */
export function synthesizeIntent(title: string | undefined | null): Intent {
  return {
    objective: title === undefined || title === null || title === "" ? UNTITLED_OBJECTIVE : title,
    source: "user",
  };
}

/** What `familyRootTitle` needs to know about a lineage: its title and the barrier version it forked from (merge: `ours`). */
export interface FamilyLineage {
  readonly title: string;
  readonly forkedFrom?: string | null;
}
export interface FamilyLookup {
  lineage(id: string): FamilyLineage | undefined;
  /** The lineage that OWNS a version (its `blueprint_operations.result_version`, else a genesis). */
  lineageOfVersion(versionHash: string): string | undefined;
}

/**
 * The title of the FAMILY ROOT lineage: follow `forkedFrom` (a barrier VERSION hash) to its owning
 * lineage until a lineage with no parent. Forks, rebases and merges inherit the root's intent
 * because `apply` never changes intent and scrub must reproduce hashes. A cycle or a dangling
 * pointer stops the walk at the last lineage reached.
 */
export function familyRootTitle(lineageId: string, lookup: FamilyLookup): string | undefined {
  const seen = new Set<string>();
  let current = lineageId;
  let last = lookup.lineage(current);
  while (last !== undefined && !seen.has(current)) {
    seen.add(current);
    if (last.forkedFrom === undefined || last.forkedFrom === null) return last.title;
    const owner = lookup.lineageOfVersion(last.forkedFrom);
    const parent = owner === undefined ? undefined : lookup.lineage(owner);
    if (owner === undefined || parent === undefined) return last.title;
    current = owner;
    last = parent;
  }
  return last?.title;
}
