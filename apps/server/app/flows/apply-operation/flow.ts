import {
  type Blueprint,
  type Operation,
  Operation as OperationSchema,
  applyOperation,
} from "@genui/shared";
import { flow$ } from "@loom/core";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";

// ── apply-operation ──────────────────────────────────────────────────────────
// Every authoring mutation is a semantic Operation, and in Loom the operation
// log IS the event log (design tenet #4): each op runs through this flow, so its
// run events ARE the operation history. The reducer is pure and total — a
// deterministic fold with no effects — which is exactly what loom's replay model
// wants (re-running the flow reproduces the identical result). Invalid ops are
// typed failures returned in the output, not thrown, so the caller (the VCS
// service) can surface a `guard$`-style validation report rather than a stack.

export interface ApplyOperationInput {
  /** The base version the op is applied to (full artifact, carries versionHash). */
  base: Blueprint;
  op: Operation;
}

export interface ApplyOperationOutput {
  ok: boolean;
  /** The reduced blueprint (unhashed; parents = [base.versionHash]) on success. */
  blueprint?: Blueprint;
  error?: string;
}

const runner: FlowRunner<ApplyOperationInput, ApplyOperationOutput> = async (_ctx, input) => {
  // Defensive parse: the op crosses the HTTP boundary, so validate its shape
  // before the reducer trusts it (the closed vocabulary is the safety net).
  const parsed = OperationSchema.safeParse(input.op);
  if (!parsed.success) {
    return {
      ok: false,
      error: `invalid operation: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  const res = applyOperation(input.base, parsed.data);
  return res.ok ? { ok: true, blueprint: res.value } : { ok: false, error: res.error };
};

export const ApplyOperationFlow: RegisteredFlow = {
  definition: flow$({
    id: "apply-operation",
    name: "Apply an authoring operation to a blueprint",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<ApplyOperationInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<ApplyOperationOutput>,
    steps: [],
    effectClass: "pure",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
