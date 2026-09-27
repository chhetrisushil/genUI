import type { TransientInvoker } from "@loom-ui/hydration";
import type { TransientInvokeOptions } from "@loom/effect-runtime";
import { fanout$ } from "@loom/orchestration";
import { MCP_INVOKE_TOOL_ID, mcpInvoke$ } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID, sandboxEval$ } from "@loom/plugin-sandbox";
import type { ExecutionContext } from "@loom/workflow-runtime";

// ── How a plan's sample calls run ───────────────────────────────────────────
// validatePlan samples every planned tool once and proves every script in the sandbox. In a
// durable flow those are RECORDED steps (fanout$ over mcpInvoke$ / sandboxEval$) — a crash
// resumes mid-pipeline. Inside a planner's `ctx.decide` they are TRANSIENT (`invokeTransient`
// of the same registered effects: middleware and authz apply, nothing is journaled) — the
// whole decision is the recorded unit. Same fan-out (4), same order, same failure surface.

export interface McpInput {
  toolName: string;
  args: Record<string, unknown>;
  expectedSchemaHash: string;
}
export interface SandboxInput {
  scriptRef: { __loomContent: string };
  input: unknown;
}

export interface PlanExecutor {
  /** One wave of tool samples; rejects with the first TypedFailure (the caller classifies it). */
  mcpMany(inputs: McpInput[], tag: string): Promise<unknown[]>;
  sandboxMany(inputs: SandboxInput[], tag: string): Promise<unknown[]>;
  sandboxOne(input: SandboxInput, tag: string): Promise<unknown>;
}

export const SAMPLE_FANOUT = 4;

export function durableExecutor(ctx: ExecutionContext): PlanExecutor {
  return {
    mcpMany: (inputs, tag) => fanout$(ctx, mcpInvoke$(tag), inputs, { limit: SAMPLE_FANOUT }),
    sandboxMany: (inputs, tag) => fanout$(ctx, sandboxEval$(tag), inputs, { limit: SAMPLE_FANOUT }),
    sandboxOne: (input, tag) => ctx.run(sandboxEval$(tag), input),
  };
}

/** Bounded, order-preserving map: at most `limit` calls in flight, results by input index.
 * After the first rejection no further item is started (the wave's result is already lost). */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (failed || i >= items.length) return;
      try {
        results[i] = await fn(items[i] as T);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

export function transientExecutor(
  invoker: TransientInvoker,
  opts: { signal?: AbortSignal; label?: string } = {}
): PlanExecutor {
  const call: TransientInvokeOptions = {
    label: opts.label ?? "genui.planner.sample",
    ...(opts.signal !== undefined && { signal: opts.signal }),
  };
  const mcp = (i: McpInput): Promise<unknown> =>
    invoker.invokeTransient(MCP_INVOKE_TOOL_ID, i, call);
  const sandbox = (i: SandboxInput): Promise<unknown> =>
    invoker.invokeTransient(SANDBOX_TOOL_ID, i, call);
  return {
    mcpMany: (inputs) => mapLimit(inputs, SAMPLE_FANOUT, mcp),
    sandboxMany: (inputs) => mapLimit(inputs, SAMPLE_FANOUT, sandbox),
    sandboxOne: (input) => sandbox(input),
  };
}
