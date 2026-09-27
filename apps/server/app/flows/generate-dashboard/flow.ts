import type { CanonicalDataShape, PublicLayoutSchema, TokenUsage } from "@genui/shared";
import { pruneFilterCatalogue } from "@genui/shared";
import { flow$ } from "@loom/core";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { catalogueDocFor } from "../../compose/catalogue";
import { durableExecutor } from "../../compose/executor";
import type { PrivateExecutionManifest } from "../../compose/manifest";
import type { AttemptTrace, GenerationOutcome } from "../../compose/outcome";
import { summarizeGeneration } from "../../compose/outcome";
import type { GeneratePlan, LlmParsed } from "../../compose/validate";
import { sumUsage } from "../../compose/validate";
import { validatePlan } from "../../compose/validatePlan";
import { type GenerateLlmInput, LLM_GENERATE, llmStep$ } from "../../llm/effects";
import type { ToolInfo } from "../../wiring";
import { formatToolDocs } from "../../wiring";
import { reaches$, reachesAll$ } from "../declare";

// ── generate-dashboard ───────────────────────────────────────────────────────
// NL prompt (+ optional PRD) → ONE generate call (intent WHAT/WHY + composed
// plan together) → validated artifacts. Merging intent and compose into a single
// LLM call roughly halves Gemini usage per generation. Every LLM call, sample
// MCP call, and sandbox eval is a recorded step; a crash resumes mid-pipeline.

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
  layout?: PublicLayoutSchema;
  manifest?: PrivateExecutionManifest;
  data?: Record<string, CanonicalDataShape>;
  /** LLM tokens this generation spent (summed over every model call, incl. retries). */
  tokens?: TokenUsage;
  /**
   * How this generation actually ended — clean, retried, partial or failed —
   * with the failure kinds that got it there. Always present, including on the
   * failure path, because a generation that produced nothing is the single most
   * important thing for a quality baseline to count.
   */
  outcome?: GenerationOutcome;
}

const runner: FlowRunner<GenerateInput, GenerateOutput> = async (ctx, input) => {
  // A PRD/document is folded into the request so the WHAT/WHY split is grounded
  // in the stated requirements (Flow 2 §3.1).
  const effectivePrompt =
    input.document !== undefined && input.document.trim().length > 0
      ? `${input.prompt}\n\nPRODUCT REQUIREMENTS DOCUMENT (build a dashboard realizing the data/observability needs it describes):\n${input.document.slice(0, 12000)}`
      : input.prompt;

  const base: GenerateLlmInput = {
    prompt: effectivePrompt,
    catalogue: catalogueDocFor(input.userId),
    toolDocs: formatToolDocs(input.tools),
    nowIso: input.nowIso,
    ownerId: input.userId,
    ...(input.brandGuide !== undefined && { brandGuide: input.brandGuide }),
  };

  // One generate call (intent + compose merged) per attempt, then validate
  // against live tools; on validation failure, one more attempt with the
  // failures appended (a NEW step identity per pass).
  let lastError = "";
  const tokens = { input: 0, output: 0 }; // summed over every model call below
  // One entry per pass, whatever happens in it — `summarizeGeneration` turns the
  // trace into the outcome, so every `return` below just hands it the same list.
  const trace: AttemptTrace[] = [];
  for (const attempt of [0, 1]) {
    const genInput: GenerateLlmInput =
      attempt === 0 ? base : { ...base, previousError: { error: lastError, raw: "" } };
    let parseRetried = false;
    let planRes = (await ctx.run(
      llmStep$<GenerateLlmInput>(`generate@a${attempt}`, LLM_GENERATE),
      genInput
    )) as LlmParsed<GeneratePlan>;
    sumUsage(tokens, planRes.usage);
    if (!planRes.ok) {
      planRes = (await ctx.run(
        llmStep$<GenerateLlmInput>(`generate@a${attempt}#retry`, LLM_GENERATE),
        {
          ...genInput,
          previousError: { error: planRes.error, raw: planRes.raw },
        }
      )) as LlmParsed<GeneratePlan>;
      sumUsage(tokens, planRes.usage);
      parseRetried = true;
    }
    if (!planRes.ok) {
      lastError = planRes.error;
      trace.push({
        parseRetried,
        planParsed: false,
        widgetsPlanned: 0,
        widgetsValidated: 0,
        diagnostics: [],
      });
      continue;
    }
    const plan = planRes.value;
    ctx.emit("PLAN_COMPOSED", {
      what: plan.components.filter((c) => c.role === "what").length,
      why: plan.components.filter((c) => c.role === "why").length,
    });

    const result = await validatePlan(
      durableExecutor(ctx),
      plan,
      input.tools,
      input.blueprintId,
      plan.title,
      input.userId,
      input.nowIso,
      `@a${attempt}`
    );
    if (result.failures.length === 0) {
      trace.push({
        parseRetried,
        planParsed: true,
        widgetsPlanned: plan.components.length,
        widgetsValidated: plan.components.length,
        diagnostics: [],
      });
      return {
        ok: true,
        summary: plan.summary,
        layout: result.artifacts.layout,
        manifest: result.artifacts.manifest,
        data: result.data,
        tokens,
        outcome: summarizeGeneration(trace),
      };
    }
    // Partial success on the final attempt: keep the components that validated.
    if (attempt === 1 && Object.keys(result.data).length > 0) {
      const goodHandles = new Set(Object.keys(result.data));
      // Keep a component when its data validated OR when it has no data at all.
      // A static widget — a note explaining the dashboard, a form, a control
      // panel — carries its content inline and never hydrates, so nothing about
      // it CAN fail validation. Requiring a validated handle dropped every one
      // of them from a partial result, deleting the model's own commentary
      // because some unrelated widget's tool wiring was wrong.
      const components = result.artifacts.layout.components.filter(
        (c) => c.opaqueHandle === undefined || goodHandles.has(c.opaqueHandle)
      );
      const filters = pruneFilterCatalogue(
        result.artifacts.layout.filters,
        components.map((c) => c.id)
      );
      const layout = {
        ...result.artifacts.layout,
        components,
        // Dropping a widget narrows what the dashboard can be filtered by.
        ...(filters === undefined ? {} : { filters }),
      };
      const manifest = {
        nodes: result.artifacts.manifest.nodes.filter((n) => goodHandles.has(n.outputHandle)),
      };
      trace.push({
        parseRetried,
        planParsed: true,
        widgetsPlanned: plan.components.length,
        widgetsValidated: components.length,
        diagnostics: result.diagnostics,
      });
      const dropped = plan.components.length - components.length;
      return {
        ok: true,
        summary: `${plan.summary} (I dropped ${dropped} widget(s) whose data wiring failed validation.)`,
        layout,
        manifest,
        data: result.data,
        tokens,
        outcome: summarizeGeneration(trace),
      };
    }
    trace.push({
      parseRetried,
      planParsed: true,
      widgetsPlanned: plan.components.length,
      widgetsValidated: 0,
      diagnostics: result.diagnostics,
    });
    lastError = `The previous plan failed validation:\n- ${result.failures.join("\n- ")}`;
  }

  return {
    ok: false,
    error: `I couldn't build that dashboard. Last problem: ${lastError.slice(0, 400)}`,
    tokens,
    outcome: summarizeGeneration(trace),
  };
};

export const GenerateDashboardFlow: RegisteredFlow = {
  definition: flow$({
    id: "generate-dashboard",
    name: "Generate dashboard from intent",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<GenerateInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<GenerateOutput>,
    steps: [reaches$(LLM_GENERATE), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
