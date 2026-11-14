import type { TransientInvokeOptions } from "@loomwork/effect-runtime";
import { fanout$ } from "@loomwork/orchestration";
import { MCP_INVOKE_TOOL_ID, mcpInvoke$ } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID, sandboxEval$ } from "@loomwork/plugin-sandbox";
import type { TransientInvoker } from "@loomwork/ui-hydration";
import { declareReach } from "@loomwork/verify";
import type { ExecutionContext } from "@loomwork/workflow-runtime";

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

// Declared reach (loom L32): a flow that calls `durableExecutor(ctx)` hands its ctx to these three
// RECORDED steps and nothing else (`ctx.run` / `fanout$` over `mcpInvoke$` and `sandboxEval$`).
// Pinned against the real executor in `verifyReach.test.ts`.
declareReach(durableExecutor, { run: [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID] });

/**
 * Bounded, order-preserving map: at most `limit` calls in flight, results by input index.
 * Fail-fast like loom's `parallelLimit` (the durable path's `ctx.parallel`): the first
 * rejection aborts the shared signal every call received, no further item starts, and the
 * map rejects with that first error only after EVERY started call has settled — nothing is
 * left running unobserved behind a rejected wave.
 */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  outer: AbortSignal | undefined,
  fn: (item: T, signal: AbortSignal) => Promise<R>
): Promise<R[]> {
  const controller = new AbortController();
  const signal = outer ? AbortSignal.any([outer, controller.signal]) : controller.signal;
  const results = new Array<R>(items.length);
  let cursor = 0;
  let errored = false;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (errored) return;
      const i = cursor++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], signal);
      } catch (err) {
        if (!errored) {
          errored = true;
          firstError = err;
          controller.abort(err);
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  // Only the FIRST error of a wave is kept. A control-plane refusal (denial/quota) that lands
  // after a sibling's plain TypedFailure would be reported as that failure, but a refusal applies
  // to the whole tool, so every call of the wave is refused together — practically unreachable.
  // Not "preferring" a control-plane error later is deliberate: once we abort the wave, in-flight
  // siblings reject with an AbortError WE caused, which must not replace the real first error.
  if (errored) throw firstError;
  return results;
}

export function transientExecutor(
  invoker: TransientInvoker,
  opts: { signal?: AbortSignal; label?: string } = {}
): PlanExecutor {
  const label = opts.label ?? "genui.planner.sample";
  const call = (signal: AbortSignal | undefined): TransientInvokeOptions => ({
    label,
    ...(signal !== undefined && { signal }),
  });
  const mcp = (i: McpInput, signal?: AbortSignal): Promise<unknown> =>
    invoker.invokeTransient(MCP_INVOKE_TOOL_ID, i, call(signal));
  const sandbox = (i: SandboxInput, signal?: AbortSignal): Promise<unknown> =>
    invoker.invokeTransient(SANDBOX_TOOL_ID, i, call(signal));
  return {
    mcpMany: (inputs) => mapLimit(inputs, SAMPLE_FANOUT, opts.signal, mcp),
    sandboxMany: (inputs) => mapLimit(inputs, SAMPLE_FANOUT, opts.signal, sandbox),
    sandboxOne: (input) => sandbox(input, opts.signal),
  };
}
