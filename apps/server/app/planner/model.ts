import type { TransientInvokeOptions } from "@loomwork/effect-runtime";
import type { TransientInvoker } from "@loomwork/ui-hydration";
import type { ComposePlan, GeneratePlan, LlmParsed, RepairOutput } from "../compose/validate";
import {
  type GenerateLlmInput,
  LLM_GENERATE,
  LLM_REFINE,
  LLM_REPAIR,
  type RefineInput,
  type RepairInput,
} from "../llm/effects";

// ── The planner's model calls are genUI's registered llm EFFECTS ─────────────
// Invoked transiently (ADR 0066) from inside a `ctx.decide`: the effect runtime's middleware
// (retry, the stream budget guard, profiling) and the provider's own quota handling all still
// run; nothing is journaled — the DECISION is. Every call returns `LlmParsed<T>` with the usage
// the provider reported — `{inputTokens, outputTokens}`, the same shape as loom-ui's
// PlannerUsage, and ABSENT when the provider reported none — so the planner can sum tokens into
// its PlanReport without an adapter.

export interface GenuiModel {
  generate(input: GenerateLlmInput, signal?: AbortSignal): Promise<LlmParsed<GeneratePlan>>;
  refine(input: RefineInput, signal?: AbortSignal): Promise<LlmParsed<ComposePlan>>;
  repair(input: RepairInput, signal?: AbortSignal): Promise<LlmParsed<RepairOutput>>;
}

const opts = (label: string, signal?: AbortSignal): TransientInvokeOptions => ({
  label,
  ...(signal !== undefined && { signal }),
});

export function transientModel(invoker: TransientInvoker): GenuiModel {
  return {
    generate: (input, signal) =>
      invoker.invokeTransient<GenerateLlmInput, LlmParsed<GeneratePlan>>(
        LLM_GENERATE,
        input,
        opts("genui.planner.generate", signal)
      ),
    refine: (input, signal) =>
      invoker.invokeTransient<RefineInput, LlmParsed<ComposePlan>>(
        LLM_REFINE,
        input,
        opts("genui.planner.refine", signal)
      ),
    repair: (input, signal) =>
      invoker.invokeTransient<RepairInput, LlmParsed<RepairOutput>>(
        LLM_REPAIR,
        input,
        opts("genui.planner.repair", signal)
      ),
  };
}
