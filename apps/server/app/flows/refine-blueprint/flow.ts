import type { RefinePlan } from "@genui/shared";
import { flow$ } from "@loomwork/core";
import type { Experience, Operation } from "@loomwork/ui-core";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import { describeExperience, materializeExperienceEdits } from "../../authoring/refine";
import type { LlmParsed } from "../../compose/validate";
import { sumUsage } from "../../compose/validate";
import { LLM_REFINE } from "../../llm/effects";
import { LLM_REFINE_BP, type RefineBpLlmInput, llmStep$ } from "../../llm/effects";
import { reaches$, reachesAll$ } from "../declare";

// ── refine-blueprint ─────────────────────────────────────────────────────────
// Conversational refinement (design §3.4 / Phase 3). The model turns a natural-
// language instruction over the CURRENT Experience into high-level edit intents;
// those are materialized DETERMINISTICALLY into loom-ui operations (order keys salted
// by the author) and PROVEN by folding them onto the Experience before we accept them
// (a guard). A failure loops the model with the error. The output is the set of ops the
// caller lands as a single `prompt` operation (`landRefinement`) — so scrub replays
// with zero model calls while rebase can re-invoke the instruction.

export interface RefineBpFlowInput {
  experience: Experience;
  instruction: string;
  /** The authenticated principal: salts the order keys the materialiser mints. */
  author: string;
}

export interface RefineBpFlowOutput {
  ok: boolean;
  error?: string;
  summary?: string;
  materialized?: Operation[];
  tokens: { input: number; output: number };
}

const runner: FlowRunner<RefineBpFlowInput, RefineBpFlowOutput> = async (ctx, input) => {
  const tokens = { input: 0, output: 0 };
  const layoutDesc = describeExperience(input.experience);
  const base: RefineBpLlmInput = { instruction: input.instruction, layoutDesc };
  let lastError = "";

  for (const attempt of [0, 1, 2]) {
    const llmInput: RefineBpLlmInput =
      attempt === 0 ? base : { ...base, previousError: { error: lastError, raw: "" } };
    const res = (await ctx.run(
      llmStep$<RefineBpLlmInput>(`refine-bp@a${attempt}`, LLM_REFINE_BP),
      llmInput
    )) as LlmParsed<RefinePlan>;
    sumUsage(tokens, res.usage);
    if (!res.ok) {
      lastError = res.error;
      continue;
    }
    // Materialize + validate against the actual tree (mints ids/order keys, proves
    // every intent applies). Invalid → loop the model with the exact reason.
    const materialized = materializeExperienceEdits(
      input.experience,
      res.value.edits,
      input.author
    );
    if (!materialized.ok) {
      lastError = materialized.error;
      continue;
    }
    return { ok: true, summary: res.value.summary, materialized: materialized.value, tokens };
  }
  return { ok: false, error: `couldn't apply that change: ${lastError.slice(0, 300)}`, tokens };
};

export const RefineBlueprintFlow: RegisteredFlow = {
  definition: flow$({
    id: "refine-blueprint",
    name: "Conversational refinement of a blueprint",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineBpFlowInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RefineBpFlowOutput>,
    steps: [reaches$(LLM_REFINE_BP)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
