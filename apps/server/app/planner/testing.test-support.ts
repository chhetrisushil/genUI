import { EffectRuntime } from "@loomwork/effect-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loomwork/llm";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import type { TransientInvoker } from "@loomwork/ui-hydration";
import { type DecideContext, type DecideScope, scopeInvoker } from "@loomwork/ui-planner";
import { offlineComposeEffects } from "../../test/fixtures";
import { OfflineLlmProvider } from "../llm/offline";
import { scripts } from "../wiring";
import { GenuiPlanner } from "./genuiPlanner";
import { transientModel } from "./model";

// Test support shared by every planner suite (a *.test-support.ts, so importing it does not
// re-run another suite's tests).

/** The scope of a context that was given none: any call through it fails loudly. */
const closedScope: DecideScope = {
  invokeTransient: () => Promise.reject(new Error("this test context carries no decide scope")),
};

/** A recording decide context: the first call runs the decider, the second is served. */
export function recordingContext(
  scope: DecideScope = closedScope
): DecideContext & { decisions: Map<string, unknown> } {
  const decisions = new Map<string, unknown>();
  return {
    decisions,
    async decide<T>(id: string, decider: (s: DecideScope) => T | Promise<T>): Promise<T> {
      if (decisions.has(id)) return JSON.parse(JSON.stringify(decisions.get(id))) as T;
      const v = await decider(scope);
      decisions.set(id, JSON.parse(JSON.stringify(v)));
      return v;
    },
  };
}

/**
 * A scope shaped like loom's (L30): every call runs on `fx` AS `executionId` (workflowId + callKey
 * stamped, exactly the `as` the real scope builds), and is recorded with that identity.
 */
export function stampingScope(
  fx: TransientInvoker & { invokeTransient: EffectRuntime["invokeTransient"] },
  executionId: string,
  workflowId = "generate-dashboard"
): DecideScope & { calls: { identity: string; toolId: string }[] } {
  const calls: { identity: string; toolId: string }[] = [];
  return {
    calls,
    invokeTransient: (toolId, input, o) => {
      calls.push({ identity: executionId, toolId });
      return fx.invokeTransient(toolId, input, {
        as: { workflowId, executionId, callKey: `decide:d:${calls.length - 1}` },
        ...(o?.signal !== undefined && { signal: o.signal }),
      });
    },
  };
}

/** A planner whose model AND tool calls are built per decider from the scope, as production's is. */
export function scopedPlanner(provider: LlmProvider): { planner: GenuiPlanner; fx: EffectRuntime } {
  const fx = new EffectRuntime();
  offlineComposeEffects(fx, provider);
  const planner = new GenuiPlanner({
    model: (scope) => transientModel(scopeInvoker(scope)),
    invoker: (scope) => scopeInvoker(scope),
    scripts,
    modelId: "offline",
  });
  return { planner, fx };
}

/** Counts model calls and reports usage like a live provider does. */
export function countingProvider(inner: LlmProvider): LlmProvider & { calls: number } {
  const p = {
    calls: 0,
    complete: async (req: LlmRequest): Promise<LlmResponse> => {
      p.calls += 1;
      return { ...(await inner.complete(req)), usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
  return p;
}

/** A planner over `provider` exactly as given (no usage injected), with its own effect runtime. */
export function plannerOver(provider: LlmProvider): GenuiPlanner {
  const fx = new EffectRuntime();
  offlineComposeEffects(fx, provider);
  return new GenuiPlanner({ model: transientModel(fx), invoker: fx, scripts, modelId: "offline" });
}

/** The planner over the offline harness: offline model (or `inner`), fake MCP, the real sandbox on `wiring.scripts`. */
export function offlinePlanner(inner: LlmProvider = new OfflineLlmProvider()): {
  planner: GenuiPlanner;
  provider: ReturnType<typeof countingProvider>;
  fx: EffectRuntime;
} {
  const provider = countingProvider(inner);
  const fx = new EffectRuntime();
  offlineComposeEffects(fx, provider);
  const planner = new GenuiPlanner({
    model: transientModel(fx),
    invoker: fx,
    scripts,
    modelId: "offline",
  });
  return { planner, provider, fx };
}

/**
 * Counts the TOOL and SANDBOX invocations that go through `fx.invokeTransient` (model calls are
 * counted by the provider instead). A replay negative control reads this before and after: a
 * replay must leave both at zero growth, which "no model call" alone does not show.
 */
export function countToolInvocations(fx: EffectRuntime): { tool: number; sandbox: number } {
  const counts = { tool: 0, sandbox: 0 };
  const real = fx.invokeTransient.bind(fx) as (...a: unknown[]) => Promise<unknown>;
  (fx as unknown as { invokeTransient: unknown }).invokeTransient = (
    toolId: string,
    ...rest: unknown[]
  ) => {
    if (toolId === MCP_INVOKE_TOOL_ID) counts.tool += 1;
    if (toolId === SANDBOX_TOOL_ID) counts.sandbox += 1;
    return real(toolId, ...rest);
  };
  return counts;
}

/** An error that is a control-plane refusal by NAME, the way loom's errors cross a package boundary. */
export function namedError(name: string, message = `${name} (test)`): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}

/**
 * Make every `sandbox.eval` through `fx.invokeTransient` fail with `fail(n)` (n = 0-based call
 * index); everything else passes through. `n` lets a test fail the batch with a plain crash and
 * the per-script re-run with the control-plane error.
 */
export function failSandbox(fx: EffectRuntime, fail: (n: number) => Error): { calls: number } {
  const state = { calls: 0 };
  const real = fx.invokeTransient.bind(fx) as (...a: unknown[]) => Promise<unknown>;
  (fx as unknown as { invokeTransient: unknown }).invokeTransient = (
    toolId: string,
    ...rest: unknown[]
  ) => {
    if (toolId === SANDBOX_TOOL_ID) return Promise.reject(fail(state.calls++));
    return real(toolId, ...rest);
  };
  return state;
}
