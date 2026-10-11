import { type ExperienceNode, type KeyConflict, keyConflicts } from "@loom-ui/core";

// ── The localization conflict a three-plane merge cannot see (6.2 / A4a) ─────
//
// genUI's own detector (`localization-merge.ts`, wired into `mergeThreePlane`) is replaced by
// loom-ui's: `mergeExperiences` raises the same conflict itself, as a `message/message` entry on the
// layout plane whose `ref` is the key and whose `detail` is the sentence below. This module is the
// standalone entry for a caller that has the three trees and no merge in hand (the presubmit
// preview, the authoring panel), and it re-exports the one-line description so the wording has ONE
// source. The old module stays until A4b deletes `mergeThreePlane`'s callers.

export type ExperienceLocalizationConflict = KeyConflict;

/** Keys that mean two different things in a merged tree (loom-ui's `keyConflicts`). */
export function experienceLocalizationConflicts(
  ours: ExperienceNode,
  theirs: ExperienceNode,
  merged: ExperienceNode
): readonly ExperienceLocalizationConflict[] {
  return keyConflicts(ours, theirs, merged);
}

/** A one-line description for the merge report; byte-identical to `mergeExperiences`' `detail`. */
export function describeExperienceLocalizationConflict(
  conflict: ExperienceLocalizationConflict
): string {
  const sides = conflict.sides.map((s) => `${s.from} says "${s.message}" (${s.nodeId})`).join(", ");
  return `key "${conflict.key}" means two different things: ${sides}`;
}
