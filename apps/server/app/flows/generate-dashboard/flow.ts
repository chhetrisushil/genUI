import type { CanonicalDataShape, TokenUsage } from "@genui/shared";
import { flow$ } from "@loomwork/core";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import { type Experience, genesis } from "@loomwork/ui-core";
import type { PlanReport } from "@loomwork/ui-planner";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import type { GenerationOutcome } from "../../compose/outcome";
import { catalogFor } from "../../experience/catalog";
import { type DashboardFields, blockingFindings } from "../../experience/convert";
import { LLM_GENERATE } from "../../llm/effects";
import { foldAndRecord } from "../../planner/composed";
import { capabilitiesFromTools } from "../../planner/context";
import { planner } from "../../planner/instance";
import type { ToolInfo } from "../../wiring";
import { reaches$ } from "../declare";

// ── generate-dashboard ───────────────────────────────────────────────────────
// NL prompt (+ optional PRD) → ONE `ctx.decide` around `GenuiPlanner.composeDashboard` (the
// generate call, tool samples and sandbox proofs all run transiently inside it, ADR 0066) →
// a sealed Experience. The `reaches$` declarations below stay: the flow still reaches those
// effects, transiently, inside the decision.

export interface GenerateInput {
  userId: string;
  prompt: string;
  /** Flow 2: a full PRD / requirements document to ground the UI in. */
  document?: string;
  blueprintId: string;
  nowIso: string;
  tools: ToolInfo[];
  /** The owning application's brand guidance, grounding composition (optional). */
  brandGuide?: string;
}

export interface GenerateOutput {
  ok: boolean;
  error?: string;
  summary?: string;
  /** The dashboard's own title (kept on the dashboard row; `intent.objective` holds the prompt). */
  title?: string;
  /** The composed Experience, sealed — what `writeCheckpoint` stores. */
  experience?: Experience;
  /** The dashboard fields beside the Experience (title, time range, filter catalogue, views). */
  fields?: DashboardFields;
  data?: Record<string, CanonicalDataShape>;
  /** QuickJS scriptRef → source: persisted before the version that runs them is written. */
  scripts?: Record<string, string>;
  /** LLM tokens this generation spent (summed over every model call, incl. retries). */
  tokens?: TokenUsage;
  /**
   * How this generation actually ended — clean, retried, partial or failed —
   * with the failure kinds that got it there. Always present, including on the
   * failure path, because a generation that produced nothing is the single most
   * important thing for a quality baseline to count.
   */
  outcome?: GenerationOutcome;
  /** The planner's report (attempts, usage, model id, decision id). */
  report?: PlanReport;
}

// One `ctx.decide` per plan (GenuiPlanner.composeDashboard): every model call, tool sample and
// sandbox proof runs inside the decision, so a replayed generation calls no model and no tool.
// The Experience is folded OUTSIDE it from the decided ops (deterministic), and recorded as the
// app's userspace event: its ref is the content address of the sealed bytes — the address
// `putVersion` writes later — so the event needs no store call.
const runner: FlowRunner<GenerateInput, GenerateOutput> = async (ctx, input) => {
  const intent = { objective: input.prompt, source: "user" as const };
  const plan = await planner("generate-dashboard").composeDashboard(
    {
      intent,
      catalog: catalogFor(input.userId),
      capabilities: capabilitiesFromTools(input.tools),
      context: {
        dashboardId: input.blueprintId,
        ownerId: input.userId,
        nowIso: input.nowIso,
        ...(input.document !== undefined && { document: input.document }),
        ...(input.brandGuide !== undefined && { brandGuide: input.brandGuide }),
      },
    },
    ctx
  );
  const tokens: TokenUsage =
    plan.report.usage === undefined
      ? { input: 0, output: 0 }
      : { input: plan.report.usage.inputTokens, output: plan.report.usage.outputTokens };
  const failure = (error: string): GenerateOutput => ({
    ok: false,
    error,
    tokens,
    outcome: plan.outcome,
    report: plan.report,
  });
  // THE gate: a plan with no ops failed; error findings are blocking only through `blockingFindings`.
  if (plan.ops.length === 0 || blockingFindings(plan.findings).length > 0)
    return failure(
      plan.findings.find((f) => f.code === "plan-failed")?.message ??
        plan.findings.find((f) => f.severity === "error")?.message ??
        "generation failed"
    );
  const folded = foldAndRecord(
    ctx,
    genesis({
      experienceId: input.blueprintId,
      intent,
      meta: { author: input.userId, createdAt: input.nowIso, sourceKind: "genui.dashboard" },
    }),
    plan.ops,
    plan.report,
    input.nowIso
  );
  if (!folded.ok) return failure(folded.finding.message);
  const { experience } = folded;
  return {
    ok: true,
    summary: plan.summary,
    title: plan.title,
    experience,
    fields: plan.fields,
    data: plan.data,
    scripts: plan.scripts,
    tokens,
    outcome: plan.outcome,
    report: plan.report,
  };
};

export const GenerateDashboardFlow: RegisteredFlow = {
  definition: flow$({
    id: "generate-dashboard",
    name: "Generate dashboard from intent",
    // 2.0.0: the runner now composes through GenuiPlanner (one ctx.decide) instead of per-step
    // effects, with the SAME declared `steps`. The flow hash covers id + version + steps, so
    // without this bump an execution started under the old runner would re-drive under the new one
    // on recovery. With it, loom REFUSES that resume (FlowCodeMismatchError) rather than folding
    // the old log with different code. The 1.0.0 runner is deliberately NOT kept registered for
    // pinned resumption: a generation/refinement is one short, gate-free request that the caller
    // retries, and keeping the old loop alive past 6.3 would defeat deleting it.
    version: "2.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<GenerateInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<GenerateOutput>,
    steps: [reaches$(LLM_GENERATE), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
