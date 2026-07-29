import { flow$ } from "@loom/core";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { GATE_SIGNAL } from "../../human/effects";

// ── approval-gate ────────────────────────────────────────────────────────────
// Human approval is a SUSPENSION (design §7). The run parks durably on the
// approval signal and resumes only when a decision is delivered — the suspension
// lives in the event log, so a multi-day wait survives worker rotation. The
// content-addressed pair (versionHash, reportHash) rides the input and is fixed
// in the run's first event, so the decision is bound to specific evidence:
// approving stale evidence is structurally impossible.
//
// Quorum is computed authoritatively from the durable votes table by the caller;
// this flow suspends ONCE and is resumed once with the final decision, which it
// returns as its output. That keeps the durable-wait semantics without racing
// concurrent resumes on a single execution.

export interface ApprovalGateInput {
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  requiredQuorum: number;
  approvers: string[];
}

export interface ApprovalDecision {
  status: "approved" | "rejected";
  votes: { approver: string; decision: "approve" | "reject" }[];
}

const runner: FlowRunner<ApprovalGateInput, ApprovalDecision> = async (ctx, _input) => {
  // Park until a decision arrives. ctx.suspend is typed Promise<never> (it throws
  // to park); the runtime substitutes the resume payload on replay.
  const decision = (await ctx.suspend({
    on: GATE_SIGNAL,
    correlationKey: "approval",
  })) as unknown as ApprovalDecision;
  return decision;
};

export const ApprovalGateFlow: RegisteredFlow = {
  definition: flow$({
    id: "approval-gate",
    name: "Human approval — durable suspension bound to (version, report)",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<ApprovalGateInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<ApprovalDecision>,
    steps: [],
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
