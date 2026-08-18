import { TypedFailure, flow$ } from "@loom/core";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { sandboxEval$ } from "@loom/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { widgetEntryFor } from "../../compose/catalogue";
import {
  CanonicalDataShapeSchema,
  type LlmParsed,
  type RepairOutput,
} from "../../compose/validate";
import { LLM_REPAIR, type RepairInput as RepairLlmInput, llmStep$ } from "../../llm/effects";
import { ensureScript } from "../../wiring";
import { reaches$, reachesAll$ } from "../declare";

// ── repair-manifest — the drift-repair loop (vision §8) ──────────────────────
// A backend deploy changed a tool's OUTPUT shape; the stored reshape script now
// produces invalid data. The agent is awakened with the OLD script + a LIVE raw
// sample, writes a new script, and we prove it in the sandbox against the
// canonical-shape gate before it replaces the old one.

export interface RepairFlowInput {
  tool: string;
  componentType: string; // widget type → required canonical shape
  oldScript: string;
  rawSample: unknown;
  nowIso: string;
  /** Dashboard owner — resolves the widget's contract against the owner's catalogue
   * (built-ins PLUS the owner's own registered components), not built-ins only. */
  ownerId?: string;
}

export interface RepairFlowOutput {
  ok: boolean;
  reshapeScript?: string;
  /** The proven canonical output for the live sample — a free re-hydration. */
  shaped?: unknown;
  error?: string;
}

const runner: FlowRunner<RepairFlowInput, RepairFlowOutput> = async (ctx, input) => {
  const entry = widgetEntryFor(input.ownerId, input.componentType);
  const shapeName = entry?.canonicalShape || undefined;
  const contract = entry?.shape ?? `a CanonicalDataShape with "type": "${shapeName}"`;

  const base: RepairLlmInput = {
    tool: input.tool,
    oldScript: input.oldScript,
    contract,
    rawSampleJson: JSON.stringify(input.rawSample).slice(0, 6000),
  };

  let lastError = "";
  for (const attempt of [0, 1]) {
    const res = (await ctx.run(
      llmStep$<RepairLlmInput>(`repair@a${attempt}`, LLM_REPAIR),
      attempt === 0 ? base : { ...base, previousError: { error: lastError, raw: "" } }
    )) as LlmParsed<RepairOutput>;
    if (!res.ok) {
      lastError = res.error;
      continue;
    }

    // Prove the new script on the live sample before accepting it.
    try {
      const shaped = await ctx.run(sandboxEval$(`prove@a${attempt}`), {
        scriptRef: await ensureScript(res.value.reshapeScript),
        input: input.rawSample,
      });
      const parsed = CanonicalDataShapeSchema.safeParse(shaped);
      if (!parsed.success) {
        lastError = `script output failed the canonical gate: ${JSON.stringify(parsed.error.issues).slice(0, 600)}`;
        continue;
      }
      if (shapeName !== undefined && parsed.data.type !== shapeName) {
        lastError = `script returned shape "${parsed.data.type}" but the widget needs "${shapeName}"`;
        continue;
      }
      return { ok: true, reshapeScript: res.value.reshapeScript, shaped: parsed.data };
    } catch (err) {
      lastError =
        err instanceof TypedFailure
          ? `script crashed in the sandbox (${err.channel}): ${JSON.stringify(err.payload)}`
          : String(err);
    }
  }

  return { ok: false, error: `repair failed: ${lastError.slice(0, 400)}` };
};

export const RepairManifestFlow: RegisteredFlow = {
  definition: flow$({
    id: "repair-manifest",
    name: "Repair drifted data mapping",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RepairFlowInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RepairFlowOutput>,
    steps: [reaches$(LLM_REPAIR), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
