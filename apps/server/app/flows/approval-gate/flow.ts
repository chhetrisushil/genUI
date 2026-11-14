import { flow$ } from "@loomwork/core";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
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

export const ApprovalGateInput = z.object({
  blueprintId: z.string(),
  versionHash: z.string(),
  reportHash: z.string(),
  requiredQuorum: z.number(),
  approvers: z.array(z.string()),
  /**
   * `reviewDigest` of what the approver is shown (services/reviewDigest.ts), recorded on the
   * park via `ctx.suspend({ viewDigest })` (loom ADR 0117) so the runtime itself refuses a resume
   * that does not echo it. Optional ONLY so an approval that parked before this field existed
   * still replays: its input has none, so it re-parks with no digest, exactly as it did.
   */
  viewDigest: z.string().optional(),
});
export type ApprovalGateInput = z.infer<typeof ApprovalGateInput>;

/**
 * The decision `castVote` delivers once quorum is reached — and, as `resumeSchemas`
 * below, the contract the runtime enforces before anything is appended.
 *
 * Derived from the real `runtime.resume` call site (services/governance.ts), NOT from
 * what the gate's name suggests: `castVote` maps each VoteRecord down to just
 * (approver, decision), deliberately leaving id/comment/createdAt out of the durable
 * log. Modelling exactly that keeps the projection intact — a schema naming fewer
 * fields would STRIP the rest permanently, and one naming more would refuse every
 * real resume genUI sends.
 */
export const ApprovalDecision = z.object({
  status: z.enum(["approved", "rejected"]),
  /** The digest the settling vote echoed (ADR 0117). Kept in the log as the durable record of
   * WHAT was approved; absent on a gate that parked before digests existed. */
  viewDigest: z.string().optional(),
  votes: z.array(
    z.object({
      approver: z.string(),
      decision: z.enum(["approve", "reject"]),
    })
  ),
});
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

const runner: FlowRunner<ApprovalGateInput, ApprovalDecision> = async (ctx, input) => {
  // Park until a decision arrives. The type argument names what the gate delivers;
  // `resumeSchemas` below is what actually enforces it, so the static type and the
  // runtime contract come from one declaration rather than a cast nobody checks.
  return ctx.suspend<ApprovalDecision>({
    on: GATE_SIGNAL,
    correlationKey: "approval",
    ...(input.viewDigest !== undefined && { viewDigest: input.viewDigest }),
  });
};

export const ApprovalGateFlow: RegisteredFlow = {
  definition: flow$({
    id: "approval-gate",
    name: "Human approval — durable suspension bound to (version, report)",
    version: "1.0.0",
    inputSchema: ApprovalGateInput,
    outputSchema: ApprovalDecision,
    // ADR 0077 — refuse a malformed decision BEFORE it is appended. A resume payload
    // cannot be rejected retroactively: once written it is a permanent fold input, and
    // it is also what ctx.suspend hands back to this runner. This gate governs
    // promotion to production, so an unchecked payload is exactly the wrong thing to
    // discover on replay.
    resumeSchemas: { [GATE_SIGNAL]: ApprovalDecision },
    steps: [],
    effectClass: "pure",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
