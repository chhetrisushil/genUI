import type { CanonicalDataShape, PublicLayoutSchema, TokenUsage } from "@genui/shared";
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
import { LLM_REFINE, type RefineInput as RefineLlmInput, llmStep$ } from "../../llm/effects";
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

export interface RefineFlowOutput {
  ok: boolean;
  error?: string;
  summary?: string;
  layout?: PublicLayoutSchema;
  manifest?: PrivateExecutionManifest;
  data?: Record<string, CanonicalDataShape>;
  /** LLM tokens this refine spent (summed over every model call, incl. retries). */
  tokens?: TokenUsage;
}

const runner: FlowRunner<RefineFlowInput, RefineFlowOutput> = async (ctx, input) => {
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

export const RefineDashboardFlow: RegisteredFlow = {
  definition: flow$({
    id: "refine-dashboard",
    name: "Refine dashboard via prompt",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineFlowInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineFlowOutput>,
    steps: [reaches$(LLM_REFINE), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
