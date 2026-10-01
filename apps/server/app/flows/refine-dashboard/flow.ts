import type { CanonicalDataShape, PublicLayoutSchema, TokenUsage } from "@genui/shared";
import type { Experience } from "@loom-ui/core";
import type { PlanReport } from "@loom-ui/planner";
import { flow$ } from "@loom/core";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { catalogueDocFor } from "../../compose/catalogue";
import { durableExecutor } from "../../compose/executor";
import type { PrivateExecutionManifest } from "../../compose/manifest";
import type { ComposePlan, LlmParsed } from "../../compose/validate";
import { sumUsage } from "../../compose/validate";
import { validatePlan } from "../../compose/validatePlan";
import { catalogFor } from "../../experience/catalog";
import { type DashboardFields, blockingFindings } from "../../experience/convert";
import { LLM_REFINE, type RefineInput as RefineLlmInput, llmStep$ } from "../../llm/effects";
import { foldAndRecord } from "../../planner/composed";
import { capabilitiesFromTools } from "../../planner/context";
import { planner } from "../../planner/instance";
import type { ToolInfo } from "../../wiring";
import { formatToolDocs } from "../../wiring";
import { reaches$, reachesAll$ } from "../declare";

// ── refine-dashboard ─────────────────────────────────────────────────────────
// Current plan (reconstructed from the head checkpoint) + user instruction →
// minimally-changed plan → validated artifacts. Same validation harness as
// generate; the route persists a new checkpoint (kind "prompt") on success.

export interface RefineFlowInput {
  userId: string;
  blueprintId: string;
  title: string;
  instruction: string;
  currentPlanJson: string;
  nowIso: string;
  tools: ToolInfo[];
  /** The owning application's brand guidance, grounding the change (optional). */
  brandGuide?: string;
}

/**
 * The Experience form of the input (a head that has an Experience): the head itself, the
 * dashboard fields beside it, and the QuickJS sources its providers run (the refine prompt shows
 * the current plan, scripts included). A head the converter refused has none of these and takes
 * the legacy form above.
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
  /** The legacy form's artifacts. */
  layout?: PublicLayoutSchema;
  manifest?: PrivateExecutionManifest;
  data?: Record<string, CanonicalDataShape>;
  /** The Experience form's: the revised head, sealed, its fields and the scripts it introduced. */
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

const legacyRunner: FlowRunner<RefineFlowInput, RefineFlowOutput> = async (ctx, input) => {
  const base: RefineLlmInput = {
    currentPlanJson: input.currentPlanJson,
    instruction: input.instruction,
    catalogue: catalogueDocFor(input.userId),
    toolDocs: formatToolDocs(input.tools),
    nowIso: input.nowIso,
    ownerId: input.userId,
    ...(input.brandGuide !== undefined && { brandGuide: input.brandGuide }),
  };

  let lastError = "";
  const tokens = { input: 0, output: 0 }; // summed over every model call below
  for (const attempt of [0, 1]) {
    const llmInput: RefineLlmInput =
      attempt === 0 ? base : { ...base, previousError: { error: lastError, raw: "" } };
    let planRes = (await ctx.run(
      llmStep$<RefineLlmInput>(`refine@a${attempt}`, LLM_REFINE),
      llmInput
    )) as LlmParsed<ComposePlan>;
    sumUsage(tokens, planRes.usage);
    if (!planRes.ok) {
      planRes = (await ctx.run(llmStep$<RefineLlmInput>(`refine@a${attempt}#retry`, LLM_REFINE), {
        ...llmInput,
        previousError: { error: planRes.error, raw: planRes.raw },
      })) as LlmParsed<ComposePlan>;
      sumUsage(tokens, planRes.usage);
    }
    if (!planRes.ok) {
      lastError = planRes.error;
      continue;
    }

    // Components whose data wiring the LLM did NOT touch: validation failures
    // there are pre-existing breakage (backend drift) — kept, not blocking;
    // the hydrate-time repair loop heals them.
    const currentPlans = new Map(
      (JSON.parse(input.currentPlanJson) as ComposePlan).components.map((c) => [
        c.id,
        JSON.stringify(c.dataPlan),
      ])
    );
    const preexisting = new Set(
      planRes.value.components
        .filter((c) => currentPlans.get(c.id) === JSON.stringify(c.dataPlan))
        .map((c) => c.id)
    );

    const result = await validatePlan(
      durableExecutor(ctx),
      planRes.value,
      input.tools,
      input.blueprintId,
      input.title,
      input.userId,
      input.nowIso,
      `@a${attempt}`,
      preexisting
    );
    if (result.failures.length === 0) {
      return {
        ok: true,
        summary: planRes.value.summary,
        layout: result.artifacts.layout,
        manifest: result.artifacts.manifest,
        data: result.data,
        tokens,
      };
    }
    lastError = `The previous plan failed validation:\n- ${result.failures.join("\n- ")}`;
  }

  return {
    ok: false,
    error: `I couldn't apply that change. Last problem: ${lastError.slice(0, 400)}`,
    tokens,
  };
};

// A head with an Experience refines through the planner; one the converter refused (it stays on
// the legacy columns until it converts) keeps the pre-6.1 loop above. Deleted in 6.3.
const runner: FlowRunner<RefineFlowInput | RefineExperienceInput, RefineFlowOutput> = (
  ctx,
  input
) =>
  "experience" in input && input.experience !== undefined
    ? experienceRunner(ctx, input)
    : legacyRunner(ctx, input as RefineFlowInput);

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
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineFlowInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineFlowOutput>,
    steps: [reaches$(LLM_REFINE), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
