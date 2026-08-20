import { type IngestIR, IngestIRSchema, type RefinePlan, RefinePlanSchema } from "@genui/shared";
import { tainted } from "@loom/classify";
import { step$ } from "@loom/core";
import type { StepDefinition } from "@loom/core";
import type { EffectRuntime } from "@loom/effect-runtime";
import { createLlmEffect } from "@loom/llm";
import type { LlmProvider } from "@loom/llm";
import { streamTokenBudget } from "@loom/middleware";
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
  TRANSLATE_SYSTEM,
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
export const LLM_TRANSLATE = "llm.translate";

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
/**
 * One batched translation. Strings are split by PROVENANCE, not for tidiness: the
 * `data` half is text a third-party MCP tool chose, so it goes to the model as
 * tainted content and arrives fenced (ADR 0085) — exactly as a reshape sample does.
 * Ids are shared across both halves so the model still replies with one object.
 */
export interface TranslateInput {
  /** BCP-47 target. */
  locale: string;
  /** id → English text written by the composer. */
  authored: Record<string, string>;
  /** id → English text derived from tool output. */
  data: Record<string, string>;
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

// ── Streaming + the K8.4 mid-flight budget (loom R9 / ADR 0020 A8) ───────────
// Applied to every effect below. What each half is actually for, since the
// outcome is identical either way (loom's R8 parity contract, pinned for our
// provider by geminiStream.test.ts):
//
// `stream: true` — nothing user-visible. These effects emit JSON that gets
// parsed, not prose shown to a human, so there is no partial to render. It is
// here because it is the ONLY way to reach `guard`: K3's other ceilings are
// admission control, deciding whether the NEXT effect runs, so a model that
// emits 100K tokens was billed in full and stopped afterwards. Streaming is what
// makes "stop it WHILE it generates" expressible at all. It costs no rate-limit
// resilience — `stream` and `complete` share one retry/backoff loop.
//
// `guard` — a backstop BELOW the provider's own ceiling, not a duplicate of it.
// The request already carries `maxOutputTokens` (16384), which Gemini enforces;
// this fires when that does not hold — a model that overruns its cap, or a
// request built with a larger one. On breach it emits QUOTA_EXCEEDED (the same
// durable fact metering writes) and throws.
//
// HONEST LIMIT: the guard adds `ctx.resources.tokens` to its estimate so the cap
// is CUMULATIVE across a step's attempts. genUI wires no metering middleware, so
// that term is 0 today and this bounds the current generation only. Wiring
// metering would make it cumulative with no change here.
const STEP_TOKEN_BUDGET = Number(process.env.GENUI_LLM_STEP_TOKEN_BUDGET ?? 20_000);

// DEFAULT OFF, and deliberately so. The streamed path is covered by loom's
// parity conformance against a mock built from the real wire format — but the
// first live call revealed a framing bug the mock had not modelled, and its
// failure mode was SILENT: zero deltas, empty content, a parse failure, and a
// quiet degrade to the offline provider that still produced a plausible
// dashboard. Nothing alarmed. That is the kind of regression a flag exists for.
//
// Flip GENUI_LLM_STREAM=1 after a live smoke check (generate a dashboard and
// confirm the summary does NOT say "Offline fallback"). Until then production
// keeps the `complete` path it has always used, and the guard below is inert —
// K8.4 needs a stream to observe.
const STREAM_ENABLED = process.env.GENUI_LLM_STREAM === "1";

const STREAMING = STREAM_ENABLED
  ? { stream: true, guard: streamTokenBudget({ maxTokens: STEP_TOKEN_BUDGET }) }
  : {};

export function registerLlmEffects(fx: EffectRuntime, provider: LlmProvider): void {
  fx.register(
    LLM_GENERATE,
    createLlmEffect<GenerateLlmInput, LlmParsed<GeneratePlan>>({
      provider,
      ...STREAMING,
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
      ...STREAMING,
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
      ...STREAMING,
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
      ...STREAMING,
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
      ...STREAMING,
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
      ...STREAMING,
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
      ...STREAMING,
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
      ...STREAMING,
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

  // Translation of GENERATED dashboard text. Registered as an effect rather than
  // called on the provider directly so it inherits what every other model call
  // here gets: K2 authorization, metering, retry — and guardRequest's fence around
  // the tool-derived half. Invoked transiently (no durable execution): a page read
  // must not start a workflow, and the result is cached in app.translations.
  fx.register(
    LLM_TRANSLATE,
    createLlmEffect<TranslateInput, LlmParsed<Record<string, string>>>({
      provider,
      ...STREAMING,
      buildRequest: (input) => ({
        system: TRANSLATE_SYSTEM,
        messages: [
          {
            role: "user",
            content: [
              `Target locale: ${input.locale}`,
              `STRINGS:\n${JSON.stringify(input.authored, null, 0)}`,
            ].join("\n\n"),
          },
          // Measure names and headlines a reshape script produced from a tool's
          // output. Same threat as a reshape sample — bytes a backend chose,
          // reaching a model — so the same fence, in a message of its own.
          ...(Object.keys(input.data).length > 0
            ? [
                {
                  role: "user" as const,
                  content: tainted(JSON.stringify(input.data, null, 0), "mcp:hydration"),
                },
              ]
            : []),
          {
            role: "user",
            content:
              "Reply with ONLY a JSON object mapping EVERY id above (from both groups, if there are two) to its translation.",
          },
        ],
        temperature: 0,
      }),
      // A record of strings: anything else (a nested object, a number) is dropped
      // by the schema rather than reaching a widget title.
      parseResponse: (res) => parseWith(z.record(z.string()), res.content),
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
