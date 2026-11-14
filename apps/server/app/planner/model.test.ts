import type { EffectMiddleware } from "@loomwork/effect-runtime";
import { EffectRuntime } from "@loomwork/effect-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loomwork/llm";
import { describe, expect, it } from "vitest";
import { LLM_GENERATE, LLM_REFINE, LLM_REPAIR, registerLlmEffects } from "../llm/effects";
import { OfflineLlmProvider } from "../llm/offline";
import { middleware } from "../middleware";
import { transientModel } from "./model";

/** The offline provider, reporting usage like a live one does. */
function metered(
  inner: LlmProvider,
  usage: { inputTokens: number; outputTokens: number }
): LlmProvider {
  return {
    complete: async (req: LlmRequest): Promise<LlmResponse> => ({
      ...(await inner.complete(req)),
      usage,
    }),
  };
}

/** A probe middleware recording what each call looked like from INSIDE the effect stack. */
function probe() {
  const seen: { toolId: string; executionId: string; signal?: AbortSignal }[] = [];
  const mw: EffectMiddleware = async (ctx, input, next) => {
    seen.push({
      toolId: ctx.toolId ?? "",
      executionId: ctx.executionId,
      ...(ctx.signal !== undefined && { signal: ctx.signal }),
    });
    return next(input);
  };
  return { seen, mw };
}

const GENERATE = {
  prompt: "sales & inventory overview",
  catalogue: "",
  toolDocs: "",
  nowIso: "2026-01-15T00:00:00.000Z",
  ownerId: "alice",
};
const REFINE = {
  currentPlanJson: JSON.stringify({ components: [] }),
  instruction: "only show EMEA",
  catalogue: "",
  toolDocs: "",
  nowIso: "2026-01-15T00:00:00.000Z",
  ownerId: "alice",
};
const REPAIR = {
  tool: "acme/sales",
  oldScript: "return input.rows",
  contract: 'a CanonicalDataShape with "type": "series"',
  rawSampleJson: JSON.stringify({ rows: [] }),
};

// What this proves, and what it does not: a transient model call traverses the effect runtime's
// middleware stack (genUI's REAL `middleware` array — the one config.ts wires — plus a probe) and
// returns the usage the provider reported, in exactly the `{inputTokens, outputTokens}` shape
// loom-ui's PlannerModel sums into its PlanReport (absent stays absent: "unreported" ≠ "free").
// genUI wires NO metering or quota middleware today (llm/effects.ts, "HONEST LIMIT"), so "quota
// accounting" here means: any middleware genUI adds later sees planner calls too — not that a
// quota is enforced.
describe("transientModel — genUI's llm effects, invoked transiently", () => {
  it("traverses the effect runtime's middleware and returns the usage the effect reported", async () => {
    const { seen, mw } = probe();
    const fx = new EffectRuntime([...middleware, mw]);
    registerLlmEffects(
      fx,
      metered(new OfflineLlmProvider(), { inputTokens: 123, outputTokens: 45 })
    );
    const res = await transientModel(fx).generate(GENERATE);
    expect(res.ok).toBe(true);
    expect(res.usage).toEqual({ inputTokens: 123, outputTokens: 45 });
    expect(seen.map((s) => s.toolId)).toEqual([LLM_GENERATE]);
  });

  it("refine and repair report usage too (repair's tokens were silently dropped before)", async () => {
    const { seen, mw } = probe();
    const fx = new EffectRuntime([...middleware, mw]);
    registerLlmEffects(fx, metered(new OfflineLlmProvider(), { inputTokens: 7, outputTokens: 3 }));
    const model = transientModel(fx);
    const refined = await model.refine(REFINE);
    const repaired = await model.repair(REPAIR);
    expect(refined.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(repaired.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(seen.map((s) => s.toolId)).toEqual([LLM_REFINE, LLM_REPAIR]);
  });

  it("a provider that reports no usage yields NO usage field — absent, never zero", async () => {
    const fx = new EffectRuntime([...middleware]);
    registerLlmEffects(fx, new OfflineLlmProvider());
    const model = transientModel(fx);
    for (const res of [
      await model.generate(GENERATE),
      await model.refine(REFINE),
      await model.repair(REPAIR),
    ]) {
      expect("usage" in res).toBe(false);
    }
  });

  it("genUI's real retry middleware re-drives a transiently failed model call", async () => {
    // Not a probe: the call recovers only because genUI's own retry middleware is in the path.
    let calls = 0;
    const inner = new OfflineLlmProvider();
    const flaky: LlmProvider = {
      complete: async (req) => {
        calls++;
        if (calls === 1) throw new Error("socket hang up");
        return { ...(await inner.complete(req)), usage: { inputTokens: 1, outputTokens: 2 } };
      },
    };
    const fx = new EffectRuntime([...middleware]);
    registerLlmEffects(fx, flaky);
    const res = await transientModel(fx).generate(GENERATE);
    expect(calls).toBe(2);
    expect(res.ok).toBe(true);
    expect(res.usage).toEqual({ inputTokens: 1, outputTokens: 2 });
  });

  it("forwards the caller's signal and labels the call for middleware correlation", async () => {
    const { seen, mw } = probe();
    const fx = new EffectRuntime([mw]);
    registerLlmEffects(fx, new OfflineLlmProvider());
    const model = transientModel(fx);
    const ac = new AbortController();
    await model.generate(GENERATE, ac.signal);
    await model.refine(REFINE);
    expect(seen[0]?.signal).toBe(ac.signal);
    expect(seen[0]?.executionId).toBe("transient:genui.planner.generate");
    expect(seen[1]?.signal).toBeUndefined();
    expect(seen[1]?.executionId).toBe("transient:genui.planner.refine");
  });

  it("an already-aborted signal stops the call before the provider runs", async () => {
    let calls = 0;
    const inner = new OfflineLlmProvider();
    const counting: LlmProvider = {
      complete: async (req) => {
        calls++;
        return inner.complete(req);
      },
    };
    const fx = new EffectRuntime([...middleware]);
    registerLlmEffects(fx, counting);
    const ac = new AbortController();
    ac.abort(new Error("caller gave up"));
    await expect(transientModel(fx).generate(GENERATE, ac.signal)).rejects.toThrow();
    expect(calls).toBe(0);
  });
});
