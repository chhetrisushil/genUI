import { type IngestIR, figmaToIR, heuristicTextToIR } from "@genui/shared";
import { flow$ } from "@loomwork/core";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import type { LlmParsed } from "../../compose/validate";
import { sumUsage } from "../../compose/validate";
import { type IngestLlmInput, LLM_INGEST, llmStep$ } from "../../llm/effects";
import { reaches$, reachesAll$ } from "../declare";

// ── ingest-blueprint ─────────────────────────────────────────────────────────
// The layout-first / intent-first ingestion adapters (design §4) converging on
// one IR. Figma is deterministic (REST node tree → IR, no model). PRD/prompt run
// the text model with a validate-and-retry loop; if the model is unavailable or
// keeps producing invalid JSON, it degrades to a deterministic heuristic parse so
// ingestion never hard-fails. (Screenshot uses a vision call outside the loom
// text-effect layer — see services/ingest.ts.) Every hydration is a run, so an
// ingestion is auditable and its token cost is recorded.

export interface IngestFlowInput {
  kind: "figma" | "prd" | "prompt";
  /** Figma REST payload (kind=figma). */
  figma?: unknown;
  /** PRD/prompt text (kind=prd|prompt). */
  text?: string;
  /** Fallback title when the source doesn't name itself. */
  title?: string;
}

export interface IngestFlowOutput {
  ir: IngestIR;
  tokens: { input: number; output: number };
  /** True when the model path fell back to the deterministic heuristic. */
  fellBack: boolean;
}

const runner: FlowRunner<IngestFlowInput, IngestFlowOutput> = async (ctx, input) => {
  const tokens = { input: 0, output: 0 };
  if (input.kind === "figma") {
    return { ir: figmaToIR(input.figma), tokens, fellBack: false };
  }

  const text = input.text ?? "";
  const title = input.title ?? "Imported";
  const base: IngestLlmInput = { text, kind: input.kind };
  let lastError: { error: string; raw: string } | undefined;
  for (const attempt of [0, 1]) {
    const llmInput: IngestLlmInput =
      attempt === 0 || lastError === undefined ? base : { ...base, previousError: lastError };
    const res = (await ctx.run(
      llmStep$<IngestLlmInput>(`ingest@a${attempt}`, LLM_INGEST),
      llmInput
    )) as LlmParsed<IngestIR>;
    sumUsage(tokens, res.usage);
    if (res.ok) return { ir: res.value, tokens, fellBack: false };
    lastError = { error: res.error, raw: res.raw };
  }
  // Model unavailable or persistently invalid → deterministic heuristic.
  return { ir: heuristicTextToIR(text, title), tokens, fellBack: true };
};

export const IngestBlueprintFlow: RegisteredFlow = {
  definition: flow$({
    id: "ingest-blueprint",
    name: "Ingest a source (Figma / PRD / prompt) into a layout IR",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<IngestFlowInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<IngestFlowOutput>,
    steps: [reaches$(LLM_INGEST)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
