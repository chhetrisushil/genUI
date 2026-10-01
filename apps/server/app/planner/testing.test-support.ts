import type { DecideContext } from "@loom-ui/planner";
import { EffectRuntime } from "@loom/effect-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loom/llm";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import { offlineComposeEffects } from "../../test/fixtures";
import { OfflineLlmProvider } from "../llm/offline";
import { scripts } from "../wiring";
import { GenuiPlanner } from "./genuiPlanner";
import { transientModel } from "./model";

// Test support shared by every planner suite (a *.test-support.ts, so importing it does not
// re-run another suite's tests).

/** A recording decide context: the first call runs the decider, the second is served. */
export function recordingContext(): DecideContext & { decisions: Map<string, unknown> } {
  const decisions = new Map<string, unknown>();
  return {
    decisions,
    async decide<T>(id: string, decider: () => T | Promise<T>): Promise<T> {
      if (decisions.has(id)) return JSON.parse(JSON.stringify(decisions.get(id))) as T;
      const v = await decider();
      decisions.set(id, JSON.parse(JSON.stringify(v)));
      return v;
    },
  };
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
