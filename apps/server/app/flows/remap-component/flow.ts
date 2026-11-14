import type { CanonicalDataShape } from "@genui/shared";
import { TypedFailure, flow$ } from "@loomwork/core";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { mcpInvoke$ } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import { sandboxEval$ } from "@loomwork/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loomwork/workflow-runtime";
import { z } from "zod";
import { widgetEntryFor } from "../../compose/catalogue";
import {
  CanonicalDataShapeSchema,
  type LlmParsed,
  type RepairOutput,
} from "../../compose/validate";
import { builtinReshape } from "../../experience/reshapers";
import { LLM_RESHAPE, type ReshapeInput, llmStep$ } from "../../llm/effects";
import { ensureScript } from "../../wiring";
import { reaches$, reachesAll$ } from "../declare";

// ── remap-component — no-code data-source remapping (Flow 2 §3.1) ────────────
// A developer repoints a widget to a different MCP tool + params. The LLM writes
// ONLY the reshape (raw tool output → the widget's fixed canonical shape); it is
// proven in the sandbox against the canonical gate before we accept it. No full
// dashboard regeneration — a single node changes.

export interface RemapInput {
  tool: string;
  componentType: string;
  expectedSchemaHash: string;
  /** Already-resolved args (time tokens expanded). Any `__user` here is replaced by {@link userId}. */
  args: Record<string, unknown>;
  /** The caller, from run-workflow's server-built context: the tool sample runs as this user (`__user`). */
  userId: string;
  /** Dashboard owner — resolves the widget's contract against the owner's catalogue
   * (built-ins PLUS the owner's own registered components), not built-ins only. */
  ownerId?: string;
}

export interface RemapOutput {
  ok: boolean;
  error?: string;
  reshapeScript?: string;
  data?: CanonicalDataShape;
}

const runner: FlowRunner<RemapInput, RemapOutput> = async (ctx, input) => {
  // The domain tools' RBAC reads `__user`: take it from the caller's identity, never from the args.
  if (typeof input.userId !== "string" || input.userId === "")
    return { ok: false, error: "remap-component needs the caller's identity (userId)" };
  const entry = widgetEntryFor(input.ownerId, input.componentType);
  const shapeName = entry?.canonicalShape || undefined;
  const contract = entry?.shape ?? `a CanonicalDataShape with "type": "${shapeName}"`;

  // 1. Sample the new tool once (recorded; schema pin verified).
  let rawSample: unknown;
  try {
    rawSample = await ctx.run(mcpInvoke$("remap-sample"), {
      toolName: input.tool,
      args: { ...input.args, __user: input.userId },
      expectedSchemaHash: input.expectedSchemaHash,
    });
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof TypedFailure
          ? `${err.channel}: ${JSON.stringify(err.payload)}`
          : String(err),
    };
  }

  // Fast path: a built-in reshaper covers this tool→widget → NO LLM call.
  const built = builtinReshape(input.tool, input.componentType, rawSample);
  if (built !== undefined) {
    const parsed = CanonicalDataShapeSchema.safeParse(built);
    if (parsed.success && (shapeName === undefined || parsed.data.type === shapeName)) {
      return { ok: true, data: parsed.data }; // reshapeScript omitted = built-in
    }
  }

  // 2. LLM writes the reshape; 3. prove it in the sandbox against the gate.
  let lastError = "";
  for (const attempt of [0, 1]) {
    const res = (await ctx.run(llmStep$<ReshapeInput>(`reshape@a${attempt}`, LLM_RESHAPE), {
      tool: input.tool,
      contract,
      rawSampleJson: JSON.stringify(rawSample).slice(0, 6000),
      ...(attempt === 1 && { previousError: { error: lastError, raw: "" } }),
    })) as LlmParsed<RepairOutput>;
    if (!res.ok) {
      lastError = res.error;
      continue;
    }
    try {
      const shaped = await ctx.run(sandboxEval$(`remap-prove@a${attempt}`), {
        scriptRef: await ensureScript(res.value.reshapeScript),
        input: rawSample,
      });
      const parsed = CanonicalDataShapeSchema.safeParse(shaped);
      if (!parsed.success) {
        lastError = `output failed the canonical gate: ${JSON.stringify(parsed.error.issues).slice(0, 500)}`;
        continue;
      }
      if (shapeName !== undefined && parsed.data.type !== shapeName) {
        lastError = `script returned "${parsed.data.type}" but the widget needs "${shapeName}"`;
        continue;
      }
      return { ok: true, reshapeScript: res.value.reshapeScript, data: parsed.data };
    } catch (err) {
      lastError =
        err instanceof TypedFailure
          ? `sandbox: ${err.channel} ${JSON.stringify(err.payload)}`
          : String(err);
    }
  }
  return {
    ok: false,
    error: `couldn't map ${input.tool} to this widget: ${lastError.slice(0, 300)}`,
  };
};

export const RemapComponentFlow: RegisteredFlow = {
  definition: flow$({
    id: "remap-component",
    name: "Remap a widget's data source",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RemapInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RemapOutput>,
    steps: [reaches$(LLM_RESHAPE), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
