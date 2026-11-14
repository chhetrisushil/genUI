import type { CanonicalDataShape, TokenUsage } from "@genui/shared";
import { flow$ } from "@loomwork/core";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import type { Experience } from "@loomwork/ui-core";
import type { PlanReport } from "@loomwork/ui-planner";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import { catalogFor } from "../../experience/catalog";
import { type DashboardFields, blockingFindings } from "../../experience/convert";
import { LLM_REFINE } from "../../llm/effects";
import { foldAndRecord } from "../../planner/composed";
import { capabilitiesFromTools } from "../../planner/context";
import { planner } from "../../planner/instance";
import type { ToolInfo } from "../../wiring";
import { reaches$, reachesAll$ } from "../declare";

// ── refine-dashboard ─────────────────────────────────────────────────────────
// The head's Experience + the user's instruction → one planner revision (a single `ctx.decide`)
// folded onto the head as the next version; the caller persists a checkpoint (kind "prompt").

/**
 * The flow's input: the head's Experience, the dashboard fields beside it, and the QuickJS sources
 * its providers run (the refine prompt shows the current plan, scripts included).
 */
export interface RefineExperienceInput {
  userId: string;
  blueprintId: string;
  instruction: string;
  /** The widget the user clicked, scoping the revision (optional). */
  scopeNodeIds?: string[];
  experience: Experience;
  fields: DashboardFields;
  scripts: Record<string, string>;
  nowIso: string;
  tools: ToolInfo[];
  brandGuide?: string;
}

export interface RefineFlowOutput {
  ok: boolean;
  error?: string;
  summary?: string;
  data?: Record<string, CanonicalDataShape>;
  /** The revised head, sealed, its fields and the scripts it introduced. */
  experience?: Experience;
  fields?: DashboardFields;
  scripts?: Record<string, string>;
  report?: PlanReport;
  /** LLM tokens this refine spent (summed over every model call, incl. retries). */
  tokens?: TokenUsage;
}

// One `ctx.decide` per revision (GenuiPlanner.reviseDashboard): the refine model calls, tool
// samples and sandbox proofs run inside the decision. The revision is exactly one `prompt`
// operation; it is folded onto the head here and recorded as EXPERIENCE_COMPOSED.
const experienceRunner: FlowRunner<RefineExperienceInput, RefineFlowOutput> = async (
  ctx,
  input
) => {
  const revision = await planner("refine-dashboard").reviseDashboard(
    {
      experience: input.experience,
      request: {
        text: input.instruction,
        ...(input.scopeNodeIds !== undefined && { scopeNodeIds: input.scopeNodeIds }),
      },
      catalog: catalogFor(input.userId),
      capabilities: capabilitiesFromTools(input.tools),
      context: {
        dashboardId: input.blueprintId,
        ownerId: input.userId,
        nowIso: input.nowIso,
        fields: input.fields,
        scripts: input.scripts,
        ...(input.brandGuide !== undefined && { brandGuide: input.brandGuide }),
      },
    },
    ctx
  );
  const tokens: TokenUsage =
    revision.report.usage === undefined
      ? { input: 0, output: 0 }
      : { input: revision.report.usage.inputTokens, output: revision.report.usage.outputTokens };
  const failure = (error: string): RefineFlowOutput => ({
    ok: false,
    error,
    tokens,
    report: revision.report,
  });
  if (revision.ops.length === 0 || blockingFindings(revision.findings).length > 0)
    return failure(
      revision.findings.find((f) => f.code === "plan-failed")?.message ??
        revision.findings.find((f) => f.severity === "error")?.message ??
        "refine failed"
    );
  const folded = foldAndRecord(ctx, input.experience, revision.ops, revision.report, input.nowIso);
  if (!folded.ok) return failure(folded.finding.message);
  return {
    ok: true,
    summary: revision.summary,
    experience: folded.experience,
    fields: revision.fields,
    data: revision.data,
    scripts: revision.scripts,
    tokens,
    report: revision.report,
  };
};

export const RefineDashboardFlow: RegisteredFlow = {
  definition: flow$({
    id: "refine-dashboard",
    name: "Refine dashboard via prompt",
    // 2.0.0: the runner now composes through GenuiPlanner (one ctx.decide) instead of per-step
    // effects, with the SAME declared `steps`. The flow hash covers id + version + steps, so
    // without this bump an execution started under the old runner would re-drive under the new one
    // on recovery. With it, loom REFUSES that resume (FlowCodeMismatchError) rather than folding
    // the old log with different code. The 1.0.0 runner is deliberately NOT kept registered for
    // pinned resumption: a generation/refinement is one short, gate-free request that the caller
    // retries, and keeping the old loop alive past 6.3 would defeat deleting it.
    version: "2.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineExperienceInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineFlowOutput>,
    steps: [reaches$(LLM_REFINE), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: experienceRunner as FlowRunner<unknown, unknown>,
};
