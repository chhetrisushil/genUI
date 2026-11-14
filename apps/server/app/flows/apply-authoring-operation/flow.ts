import { flow$ } from "@loomwork/core";
import { type Experience, type Finding, type Operation, applyAt } from "@loomwork/ui-core";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";

// ── apply-authoring-operation ────────────────────────────────────────────────
// The loom-ui counterpart of `apply-operation` (which reduces the OLD authoring Blueprint and
// stays until the flip). Every authoring mutation is a semantic Operation and the operation log
// IS the event log (design tenet #4): each op runs through this flow, so its run events are the
// operation history. The reducer is loom-ui's pure, total `applyAt`, so the run completes in one
// shot; a refusal is a typed finding in the output, never a throw.
//
// It NEVER forwards `allowDeclassify`: an author's op cannot lower a class (the trust boundary is
// the call, and no authoring call grants it). `legacyBind` is for replaying RECORDED history
// (rebase); a new write stays strict.

export interface ApplyAuthoringInput {
  base: Experience;
  op: Operation;
  /** Optimistic concurrency: the version the op was authored against (loom-ui `applyAt`). */
  baseVersion?: string;
  /** Replay of recorded history: a `bindProvider` to an undeclared handle applies. */
  legacyBind?: boolean;
}

export type ApplyAuthoringOutput =
  | { ok: true; experience: Experience }
  | { ok: false; finding: Finding };

/** The reduction itself — the flow's body, and what unit tests and scrub call directly. */
export function reduceAuthoringOp(input: ApplyAuthoringInput): ApplyAuthoringOutput {
  const r = applyAt(input.base, input.op, {
    ...(input.baseVersion !== undefined && { baseVersion: input.baseVersion }),
    ...(input.legacyBind === true && { legacyBind: true }),
  });
  return r.ok ? { ok: true, experience: r.value } : { ok: false, finding: r.finding };
}

const runner: FlowRunner<ApplyAuthoringInput, ApplyAuthoringOutput> = async (_ctx, input) =>
  reduceAuthoringOp(input);

export const ApplyAuthoringOperationFlow: RegisteredFlow = {
  definition: flow$({
    id: "apply-authoring-operation",
    name: "Apply an authoring operation to an Experience",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<ApplyAuthoringInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<ApplyAuthoringOutput>,
    steps: [],
    effectClass: "pure",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
