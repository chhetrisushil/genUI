import { type IngestIR, IngestIRSchema, type RefinePlan, RefinePlanSchema } from "@genui/shared";
import { tainted } from "@loom/classify";
import { step$ } from "@loom/core";
import type { StepDefinition } from "@loom/core";
import type { EffectRuntime } from "@loom/effect-runtime";
import { createLlmEffect } from "@loom/llm";
import type { LlmProvider } from "@loom/llm";
import { z } from "zod";
import {
  type ComposePlan,
  type GeneratePlan,
  type IntentSpec,
  IntentSpecSchema,
  type LlmParsed,
  type RepairOutput,
  RepairOutputSchema,
  composePlanSchema,
  generatePlanSchema,
  parseWith,
  withUsage,
} from "../compose/validate";
import {
  COMPOSE_SYSTEM,
  GENERATE_SYSTEM,
  INGEST_SYSTEM,
  INTENT_SYSTEM,
  REFINE_BLUEPRINT_SYSTEM,
  REFINE_SYSTEM,
  REPAIR_SYSTEM,
  RESHAPE_SYSTEM,
} from "./prompts";

// The four recorded LLM effects. Each returns LlmParsed<T> instead of throwing
// on malformed output, so flows can mint an explicit retry step carrying the
// zod error back to the model (a deliberate retry is a NEW step identity).

export const LLM_GENERATE = "llm.generate";
export const LLM_INGEST = "llm.ingest";
export const LLM_REFINE_BP = "llm.refineBlueprint";
export const LLM_INTENT = "llm.intent";
export const LLM_COMPOSE = "llm.compose";
export const LLM_REFINE = "llm.refine";
export const LLM_REPAIR = "llm.repair";
export const LLM_RESHAPE = "llm.reshape";

interface Retryable {
  previousError?: { error: string; raw: string };
}

function retryNote(input: Retryable): string {
  if (!input.previousError) return "";
  return `\n\nYour previous reply was invalid. Zod/parse error: ${input.previousError.error}\nYour previous reply began: ${input.previousError.raw.slice(0, 1500)}\nFix the problem and reply again with ONLY valid JSON per the contract.`;
}

/** The owning application's brand guidance, folded into the user message as its own
 * block so composition/refinement honors the app's voice, emphasis, and structure.
 * Empty array (spread to nothing) when the app has no guide. */
function brandGuideBlocks(guide?: string): string[] {
  if (!guide) return [];
  return [
    `BRAND STYLE GUIDE (this application's voice & design conventions — honor it in titles, wording, emphasis, and widget selection where it doesn't conflict with the data or the rules above):\n${guide}`,
  ];
}

export interface GenerateLlmInput extends Retryable {
  prompt: string;
  catalogue: string;
  toolDocs: string;
  nowIso: string;
  /** Owner whose registered components the plan may draw from (validation scope). */
  ownerId?: string;
  /** The owning application's free-text brand guidance, grounding composition. */
  brandGuide?: string;
}
export interface IngestLlmInput extends Retryable {
  /** PRD text, a prompt, or a textual description of a screenshot. */
  text: string;
  kind: "prd" | "prompt" | "screenshot";
}
export interface RefineBpLlmInput extends Retryable {
  instruction: string;
  /** A compact textual view of the current layout tree (describeLayout). */
  layoutDesc: string;
}
export interface IntentInput extends Retryable {
  prompt: string;
  nowIso: string;
}
export interface ComposeInput extends Retryable {
  intentJson: string;
  catalogue: string;
  toolDocs: string;
  nowIso: string;
  /** Owner whose registered components the composed plan may draw from. */
  ownerId?: string;
}
export interface RefineInput extends Retryable {
  currentPlanJson: string;
  instruction: string;
  catalogue: string;
  toolDocs: string;
  nowIso: string;
  /** Owner whose registered components the refined plan may draw from. */
  ownerId?: string;
  /** The owning application's free-text brand guidance, grounding the change. */
  brandGuide?: string;
}
export interface RepairInput extends Retryable {
  tool: string;
  oldScript: string;
  contract: string;
  rawSampleJson: string;
}
export interface ReshapeInput extends Retryable {
  tool: string;
  contract: string;
  rawSampleJson: string;
}

export function registerLlmEffects(fx: EffectRuntime, provider: LlmProvider): void {
  fx.register(
    LLM_GENERATE,
    createLlmEffect<GenerateLlmInput, LlmParsed<GeneratePlan>>({
      provider,
      buildRequest: (input) => ({
        system: GENERATE_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              `Current time: ${input.nowIso}`,
              `USER REQUEST:\n${input.prompt}`,
              ...brandGuideBlocks(input.brandGuide),
              `WIDGET CATALOGUE:\n${input.catalogue}`,
              `AVAILABLE MCP TOOLS:\n${input.toolDocs}`,
              `Produce the dashboard plan now.${retryNote(input)}`,
            ].join("\n\n"),
          },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res, input) =>
        withUsage(parseWith(generatePlanSchema(input.ownerId), res.content), res.usage),
    })
  );

  fx.register(
    LLM_INGEST,
    createLlmEffect<IngestLlmInput, LlmParsed<IngestIR>>({
      provider,
      buildRequest: (input) => ({
        system: INGEST_SYSTEM,
        messages: [
          {
            role: "user",
            content: `${input.kind === "screenshot" ? "DESCRIBED SCREENSHOT" : input.kind === "prd" ? "PRD" : "PROMPT"}:\n${input.text}\n\nProduce the layout IR now.${retryNote(input)}`,
          },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res) => withUsage(parseWith(IngestIRSchema, res.content), res.usage),
    })
  );

  fx.register(
    LLM_REFINE_BP,
    createLlmEffect<RefineBpLlmInput, LlmParsed<RefinePlan>>({
      provider,
      buildRequest: (input) => ({
        system: REFINE_BLUEPRINT_SYSTEM,
        messages: [
          {
            role: "user",
            content: `CURRENT LAYOUT:\n${input.layoutDesc}\n\nINSTRUCTION:\n${input.instruction}\n\nProduce the edits now.${retryNote(input)}`,
          },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res) => withUsage(parseWith(RefinePlanSchema, res.content), res.usage),
    })
  );

  fx.register(
    LLM_INTENT,
    createLlmEffect<IntentInput, LlmParsed<IntentSpec>>({
      provider,
      buildRequest: (input) => ({
        system: INTENT_SYSTEM,
        messages: [
          {
            role: "user",
            content: `Current time: ${input.nowIso}\nUser request: ${input.prompt}${retryNote(input)}`,
          },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res) => parseWith(IntentSpecSchema, res.content),
    })
  );

  fx.register(
    LLM_COMPOSE,
    createLlmEffect<ComposeInput, LlmParsed<ComposePlan>>({
      provider,
      buildRequest: (input) => ({
        system: COMPOSE_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              `Current time: ${input.nowIso}`,
              `PARSED INTENT:\n${input.intentJson}`,
              `WIDGET CATALOGUE:\n${input.catalogue}`,
              `AVAILABLE MCP TOOLS:\n${input.toolDocs}`,
              `Compose the dashboard plan now.${retryNote(input)}`,
            ].join("\n\n"),
          },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res, input) => parseWith(composePlanSchema(input.ownerId), res.content),
    })
  );

  fx.register(
    LLM_REFINE,
    createLlmEffect<RefineInput, LlmParsed<ComposePlan>>({
      provider,
      buildRequest: (input) => ({
        system: REFINE_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              `Current time: ${input.nowIso}`,
              `CURRENT DASHBOARD PLAN:\n${input.currentPlanJson}`,
              ...brandGuideBlocks(input.brandGuide),
              `WIDGET CATALOGUE:\n${input.catalogue}`,
              `AVAILABLE MCP TOOLS:\n${input.toolDocs}`,
              `USER INSTRUCTION: ${input.instruction}${retryNote(input)}`,
            ].join("\n\n"),
          },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res, input) =>
        withUsage(parseWith(composePlanSchema(input.ownerId), res.content), res.usage),
    })
  );

  fx.register(
    LLM_RESHAPE,
    createLlmEffect<ReshapeInput, LlmParsed<RepairOutput>>({
      provider,
      buildRequest: (input) => ({
        system: RESHAPE_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              `TARGET TOOL: ${input.tool}`,
              `REQUIRED CANONICAL SHAPE:\n${input.contract}`,
              "The LIVE RAW OUTPUT SAMPLE follows in the next message.",
            ].join("\n\n"),
          },
          // ADR 0085 — the sample is a third party's bytes, so it gets its own
          // message and its own taint rather than being interpolated into the
          // operator's instructions. Interpolation is what makes injection work:
          // once it is inside the template string it reads exactly like something
          // we wrote. Fenced by guardRequest as <untrusted-input origin="mcp:…">.
          { role: "user", content: tainted(input.rawSampleJson, `mcp:${input.tool}`) },
          { role: "user", content: `Write the reshape script now.${retryNote(input)}` },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res) => parseWith(RepairOutputSchema, res.content),
    })
  );

  fx.register(
    LLM_REPAIR,
    createLlmEffect<RepairInput, LlmParsed<RepairOutput>>({
      provider,
      buildRequest: (input) => ({
        system: REPAIR_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              `TOOL: ${input.tool}`,
              `OLD RESHAPE SCRIPT:\n${input.oldScript}`,
              `REQUIRED CANONICAL SHAPE:\n${input.contract}`,
              "The LIVE RAW OUTPUT SAMPLE (the NEW shape) follows in the next message.",
            ].join("\n\n"),
          },
          // ADR 0085 — see the note on LLM_RESHAPE above. This path is the more
          // exposed of the two: a repair runs precisely BECAUSE a tool's output
          // changed shape, so the sample reaching the model is, by construction,
          // something the tool started returning that we did not expect.
          { role: "user", content: tainted(input.rawSampleJson, `mcp:${input.tool}`) },
          { role: "user", content: `Write the new reshape script now.${retryNote(input)}` },
        ],
        temperature: 0.2,
      }),
      parseResponse: (res) => parseWith(RepairOutputSchema, res.content),
    })
  );
}

/** Mint an LLM step (ids follow the ADR 0061 identity rule for retries). */
export function llmStep$<TIn>(id: string, toolId: string): StepDefinition<TIn, unknown> {
  return step$<TIn, unknown>({
    id,
    name: id,
    toolId,
    inputSchema: z.unknown() as z.ZodType<TIn>,
    outputSchema: z.unknown(),
  });
}
