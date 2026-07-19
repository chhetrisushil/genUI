import type { CanonicalDataShape, PublicLayoutSchema } from "@genui/shared";
import { flow$ } from "@loom/core";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import type { PrivateExecutionManifest } from "../../compose/manifest";
import { catalogueDoc } from "../../compose/catalogue";
import type { ComposePlan, IntentSpec, LlmParsed } from "../../compose/validate";
import { validatePlan } from "../../compose/validatePlan";
import {
  type ComposeInput,
  type IntentInput,
  LLM_COMPOSE,
  LLM_INTENT,
  llmStep$,
} from "../../llm/effects";
import type { ToolInfo } from "../../wiring";
import { formatToolDocs } from "../../wiring";

// ── generate-dashboard ───────────────────────────────────────────────────────
// NL prompt → intent (WHAT/WHY) → composed plan → validated artifacts.
// Every LLM call, sample MCP call, and sandbox eval is a recorded step in the
// durable log; a crash resumes mid-pipeline. Persistence happens in the HTTP
// route after completion — the flow returns pure JSON artifacts.

export interface GenerateInput {
  userId: string;
  prompt: string;
  /** Flow 2: a full PRD / requirements document to ground the UI in. */
  document?: string;
  blueprintId: string;
  nowIso: string;
  tools: ToolInfo[];
}

export interface GenerateOutput {
  ok: boolean;
  error?: string;
  summary?: string;
  intent?: IntentSpec;
  layout?: PublicLayoutSchema;
  manifest?: PrivateExecutionManifest;
  data?: Record<string, CanonicalDataShape>;
}

const runner: FlowRunner<GenerateInput, GenerateOutput> = async (ctx, input) => {
  // A PRD/document is folded into the intent prompt so the WHAT/WHY split is
  // grounded in the stated requirements (Flow 2 §3.1).
  const effectivePrompt =
    input.document !== undefined && input.document.trim().length > 0
      ? `${input.prompt}\n\nPRODUCT REQUIREMENTS DOCUMENT (build a dashboard realizing the data/observability needs it describes):\n${input.document.slice(0, 12000)}`
      : input.prompt;

  // 1. Intent parse (one retry with the zod error appended).
  let intentRes = (await ctx.run(llmStep$<IntentInput>("intent", LLM_INTENT), {
    prompt: effectivePrompt,
    nowIso: input.nowIso,
  })) as LlmParsed<IntentSpec>;
  if (!intentRes.ok) {
    intentRes = (await ctx.run(llmStep$<IntentInput>("intent#retry", LLM_INTENT), {
      prompt: effectivePrompt,
      nowIso: input.nowIso,
      previousError: { error: intentRes.error, raw: intentRes.raw },
    })) as LlmParsed<IntentSpec>;
  }
  if (!intentRes.ok) {
    return {
      ok: false,
      error: `I couldn't understand that request (${intentRes.error.slice(0, 200)}). Try rephrasing.`,
    };
  }
  const intent = intentRes.value;
  ctx.emit("INTENT_PARSED", { what: intent.what.length, why: intent.why.length });

  // 2-3. Compose, then validate against live tools; on failures, one more
  // compose attempt with the failures appended (a NEW step identity per pass).
  const composeBase: ComposeInput = {
    intentJson: JSON.stringify(intent),
    catalogue: catalogueDoc(),
    toolDocs: formatToolDocs(input.tools),
    nowIso: input.nowIso,
  };

  let lastError = "";
  for (const attempt of [0, 1]) {
    const composeInput: ComposeInput =
      attempt === 0 ? composeBase : { ...composeBase, previousError: { error: lastError, raw: "" } };
    let planRes = (await ctx.run(
      llmStep$<ComposeInput>(`compose@a${attempt}`, LLM_COMPOSE),
      composeInput
    )) as LlmParsed<ComposePlan>;
    if (!planRes.ok) {
      planRes = (await ctx.run(llmStep$<ComposeInput>(`compose@a${attempt}#retry`, LLM_COMPOSE), {
        ...composeInput,
        previousError: { error: planRes.error, raw: planRes.raw },
      })) as LlmParsed<ComposePlan>;
    }
    if (!planRes.ok) {
      lastError = planRes.error;
      continue;
    }

    const result = await validatePlan(
      ctx,
      planRes.value,
      input.tools,
      input.blueprintId,
      intent.title,
      input.userId,
      input.nowIso,
      `@a${attempt}`
    );
    if (result.failures.length === 0) {
      return {
        ok: true,
        summary: planRes.value.summary,
        intent,
        layout: result.artifacts.layout,
        manifest: result.artifacts.manifest,
        data: result.data,
      };
    }
    // Partial success on the final attempt: keep the components that validated.
    if (attempt === 1 && Object.keys(result.data).length > 0) {
      const goodHandles = new Set(Object.keys(result.data));
      const layout = {
        ...result.artifacts.layout,
        components: result.artifacts.layout.components.filter(
          (c) => c.opaqueHandle !== undefined && goodHandles.has(c.opaqueHandle)
        ),
      };
      const manifest = {
        nodes: result.artifacts.manifest.nodes.filter((n) => goodHandles.has(n.outputHandle)),
      };
      return {
        ok: true,
        summary: `${planRes.value.summary} (I dropped ${result.failures.length} widget(s) whose data wiring failed validation.)`,
        intent,
        layout,
        manifest,
        data: result.data,
      };
    }
    lastError = `The previous plan failed validation:\n- ${result.failures.join("\n- ")}`;
  }

  return {
    ok: false,
    error: `I couldn't wire that dashboard to live data. Last problem: ${lastError.slice(0, 400)}`,
  };
};

export const GenerateDashboardFlow: RegisteredFlow = {
  definition: flow$({
    id: "generate-dashboard",
    name: "Generate dashboard from intent",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<GenerateInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<GenerateOutput>,
    steps: [],
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
