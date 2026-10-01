import { type Experience, type Finding, type Operation, replay } from "@loom-ui/core";
import { EXPERIENCE_COMPOSED, encodeValue, seal } from "@loom-ui/core/log";
import { contentAddress } from "@loom/plugin-content";
import { canonicalExperience } from "../experience/canonical";

// The step every planner-backed flow ends with: fold the decided ops onto the base, seal, and
// record the result as the app's userspace event. The ref is the content address of the sealed
// bytes — the address `putVersion` writes when the service stores the same Experience (both lay
// it out canonically, experience/canonical.ts) — so the
// event needs no store call. Deterministic over the decided ops, so it runs OUTSIDE the decision
// and re-runs on replay.

// SEMANTICS OF THE EVENT: "composed", NOT "necessarily stored". It is emitted here, inside the
// execution, before the service writes anything: a 422 (the legacy projection refuses it), a 409
// head race, or a failed repair write all leave an EXPERIENCE_COMPOSED whose `ref` names a blob
// that was never put. Consumers must treat `ref` as the address the version WOULD have, and
// resolve it through the version store before relying on it. The emit stays inside the execution
// on purpose (it is the log's record of what the model decided); do not move it after the write.

/** The slice of a flow's context this needs (`ctx.emit`). */
export interface Emitter {
  emit(type: string, payload: unknown): void;
}

export function foldAndRecord(
  ctx: Emitter,
  base: Experience,
  ops: readonly Operation[],
  by: { modelId: string },
  at: string
): { ok: true; experience: Experience } | { ok: false; finding: Finding } {
  const folded = replay(base, ops);
  if (!folded.ok) return folded;
  // Laid out canonically (experience/canonical.ts): the checkpoint writer stores the same bytes
  // however the flow's output was round-tripped on the way to it.
  const experience = seal(canonicalExperience(folded.value));
  ctx.emit(EXPERIENCE_COMPOSED, {
    ref: { __loomContent: contentAddress(encodeValue(experience)) },
    parents: experience.parents,
    ops: ops.map((op) => ({ op, by: { source: "agent", modelId: by.modelId }, at })),
  });
  return { ok: true, experience };
}
