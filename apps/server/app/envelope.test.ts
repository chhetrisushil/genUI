import { defineConfig } from "@loom/app";
import { step$ } from "@loom/core";
import { ToolEffect } from "@loom/effect-runtime";
import type { EffectContext } from "@loom/effect-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loom/llm";
import { retryMiddleware } from "@loom/middleware";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAgentLoopEffects } from "./agents/loop";
import {
  ENVELOPE_DEFAULTS,
  LLM_EFFECT_IDS,
  describeRefusal,
  envelopeConfig,
  failureMessage,
  llmRateLimit,
  resolveEnvelope,
} from "./envelope";
import { RunWorkflowFlow } from "./flows/run-workflow/flow";
import { type KillSwitchDb, PgKillSwitch } from "./killSwitch";

// The execution envelope, through loom's real `defineConfig` composition (in-memory storage) so the
// ORDER the config comments claim — kill switch -> budget -> profiler/retry -> LLM rate limit — is
// what is exercised, not a hand-built chain.

describe("resolveEnvelope", () => {
  it("defaults to the documented sizes and turns the rate limit off for the offline provider", () => {
    const live = resolveEnvelope({}, {});
    expect(live).toEqual({
      maxTokens: ENVELOPE_DEFAULTS.maxTokens,
      rate: { burst: 30, perMinute: 60 },
      spawn: { maxDepth: 2, maxFanOut: 8 },
    });
    expect(resolveEnvelope({}, { offline: true }).rate).toBeUndefined();
    // Offline changes nothing else.
    expect(resolveEnvelope({}, { offline: true }).maxTokens).toBe(ENVELOPE_DEFAULTS.maxTokens);
  });

  it("reads every override, and 0 disables a bound", () => {
    const e = resolveEnvelope({
      GENUI_BUDGET_MAX_TOKENS: "1000",
      GENUI_LLM_RATE_BURST: "15",
      GENUI_LLM_RATE_PER_MINUTE: "0.014",
      GENUI_SPAWN_MAX_DEPTH: "0",
      GENUI_SPAWN_MAX_FANOUT: "3",
    });
    expect(e.maxTokens).toBe(1000);
    expect(e.rate).toEqual({ burst: 15, perMinute: 0.014 });
    expect(e.spawn).toEqual({ maxDepth: false, maxFanOut: 3 });
    expect(resolveEnvelope({ GENUI_BUDGET_MAX_TOKENS: "0" }).maxTokens).toBeUndefined();
    expect(resolveEnvelope({ GENUI_LLM_RATE_PER_MINUTE: "0" }).rate).toBeUndefined();
    expect(resolveEnvelope({ GENUI_LLM_RATE_BURST: "0" }).rate).toBeUndefined();
  });

  it("refuses a malformed value at boot, naming the variable, instead of silently using the default", () => {
    expect(() => resolveEnvelope({ GENUI_BUDGET_MAX_TOKENS: "4OOk" })).toThrow(
      /GENUI_BUDGET_MAX_TOKENS/
    );
    expect(() => resolveEnvelope({ GENUI_LLM_RATE_BURST: "-1" })).toThrow(/GENUI_LLM_RATE_BURST/);
    expect(() => resolveEnvelope({ GENUI_LLM_RATE_BURST: "2.5" })).toThrow(/whole number/);
    expect(() => resolveEnvelope({ GENUI_SPAWN_MAX_DEPTH: "1.5" })).toThrow(
      /GENUI_SPAWN_MAX_DEPTH/
    );
  });
});

describe("describeRefusal", () => {
  it("maps each loom refusal to a plain sentence and leaves other errors alone", () => {
    expect(describeRefusal('workflow "run-workflow" stopped: incident')).toMatch(
      /paused by an administrator/
    );
    expect(describeRefusal('Rate limit exceeded for global "*" — retry after ~900ms')).toMatch(
      /too many requests/
    );
    expect(describeRefusal("Quota exceeded: execution budget exceeded (wf-1)")).toMatch(
      /model budget/
    );
    expect(describeRefusal("Spawn limit exceeded: maxDepth 2 (requested 3)")).toMatch(
      /nested steps/
    );
    // No ids leak into the sentence.
    expect(describeRefusal("Quota exceeded: execution budget exceeded (wf-secret-id)")).not.toMatch(
      /wf-secret-id/
    );
    expect(describeRefusal("plan had no ops")).toBeUndefined();
    expect(failureMessage("plan had no ops", "x")).toBe("plan had no ops");
    expect(failureMessage(undefined, "generation failed")).toBe("generation failed");
    // Gemini's own provider quota text is NOT ours: it degrades to offline, never reaches here as a refusal.
    expect(
      describeRefusal("Quota exceeded for quota metric 'generate_content_free_tier'")
    ).toBeUndefined();
  });
});

// ── a minimal flow harness over defineConfig ─────────────────────────────────

const io = { inputSchema: z.object({}).passthrough(), outputSchema: z.object({}).passthrough() };
const modelStep = step$({ id: "m", name: "m", toolId: "llm.generate", ...io });

function flowOf(id: string, runner: FlowRunner<unknown, unknown>): RegisteredFlow {
  return {
    definition: {
      _tag: "FlowDefinition",
      id,
      name: id,
      version: "1.0.0",
      ...io,
      steps: [modelStep],
    },
    runner,
  } as RegisteredFlow;
}

/** N sequential calls, each a distinct step id (a repeated id would be replayed, not run). */
const calls =
  (n: number, toolId: string): FlowRunner<unknown, unknown> =>
  async (ctx) => {
    for (let i = 0; i < n; i++) {
      await ctx.run(step$({ id: `s${i}`, name: `s${i}`, toolId, ...io }), {});
    }
    return {};
  };

/** An effect standing in for a model call that reports `tokens` of usage. */
function modelEffect(tokens: number, counter: { n: number }): ToolEffect {
  return new ToolEffect(async () => {
    counter.n++;
    return {
      usage: { inputTokens: Math.floor(tokens * 0.8), outputTokens: Math.ceil(tokens * 0.2) },
    };
  });
}

function appFor(opts: {
  flow: RegisteredFlow;
  env?: NodeJS.ProcessEnv;
  killSwitch?: PgKillSwitch;
  effects: (
    fx: Parameters<
      NonNullable<NonNullable<Parameters<typeof defineConfig>[0]["execution"]>["registerEffects"]>
    >[0]
  ) => void;
  clock?: () => number;
}) {
  const settings = resolveEnvelope(opts.env ?? {});
  return defineConfig({
    storage: { kind: "memory" },
    flows: [opts.flow],
    security: { ...(opts.killSwitch !== undefined && { killSwitch: opts.killSwitch }) },
    execution: {
      envelope: envelopeConfig(settings),
      // The same shape as middleware.ts: retry (restating the retryable:false rule), then the LLM bucket.
      effectMiddleware: [
        retryMiddleware({
          maxRetries: 2,
          isRetryable: (err) => (err as { retryable?: unknown } | null)?.retryable !== false,
        }),
        ...(settings.rate !== undefined ? [llmRateLimit(settings.rate, opts.clock)] : []),
      ],
      registerEffects: opts.effects,
    },
  });
}

describe("the envelope on a model call", () => {
  it("a typical run stays under every default: 8 model calls of 30k tokens each complete", async () => {
    const c = { n: 0 };
    const flow = flowOf("typical", calls(8, "llm.generate"));
    const app = appFor({
      flow,
      effects: (fx) => fx.register("llm.generate", modelEffect(30_000, c)),
    });
    const h = await app.runtime.start(flow, {}, { executionId: "typ" });
    expect((await h.waitForCompletion()).status).toBe("completed");
    expect(c.n).toBe(8);
    await app.close();
  });

  it("a worst-case LEGITIMATE run (6 calls, each a full 16k output + 15k prompt) fits the default budget", () => {
    // The sizing argument in envelope.ts, as an executable bound. If a prompt or maxOutputTokens
    // grows past this, the default must be revisited rather than discovered as a refused user.
    const worstCall = 16_384 + 15_000;
    expect(6 * worstCall).toBeLessThan(ENVELOPE_DEFAULTS.maxTokens / 2);
    expect(ENVELOPE_DEFAULTS.rateBurst).toBeGreaterThanOrEqual(6 * 3); // 6 calls x (1 + 2 retries)
  });

  it("a runaway execution is refused by the token budget, once, with no retry", async () => {
    const c = { n: 0 };
    const flow = flowOf("runaway", calls(50, "llm.generate"));
    const app = appFor({
      flow,
      env: { GENUI_BUDGET_MAX_TOKENS: "100000" },
      effects: (fx) => fx.register("llm.generate", modelEffect(60_000, c)),
    });
    const h = await app.runtime.start(flow, {}, { executionId: "run" });
    await expect(h.waitForCompletion()).rejects.toMatchObject({
      name: "QuotaExceededError",
      retryable: false,
    });
    // 60k, 120k (admitted: 60k < 100k), then the third is refused BEFORE it runs.
    expect(c.n).toBe(2);
    await app.close();
  });

  it("the LLM rate limit refuses only model effects, and a refusal is not retried", async () => {
    const c = { n: 0 };
    const reads = { n: 0 };
    const flow = flowOf("burst", async (ctx) => {
      // 200 non-model effects (a hydration fan-out): never rate limited.
      for (let i = 0; i < 200; i++) {
        await ctx.run(step$({ id: `r${i}`, name: `r${i}`, toolId: "mcp.invoke", ...io }), {});
      }
      for (let i = 0; i < 5; i++) {
        await ctx.run(step$({ id: `m${i}`, name: `m${i}`, toolId: "llm.generate", ...io }), {});
      }
      return {};
    });
    const app = appFor({
      flow,
      env: { GENUI_LLM_RATE_BURST: "3", GENUI_LLM_RATE_PER_MINUTE: "0.001" },
      effects: (fx) => {
        fx.register("llm.generate", modelEffect(10, c));
        fx.register("mcp.invoke", new ToolEffect(async () => ({ n: ++reads.n })));
      },
    });
    const h = await app.runtime.start(flow, {}, { executionId: "burst" });
    await expect(h.waitForCompletion()).rejects.toMatchObject({
      name: "RateLimitExceededError",
      retryable: false,
    });
    expect(reads.n).toBe(200);
    expect(c.n).toBe(3); // the burst, then refused: never reached the provider, never retried
    await app.close();
  });

  it("the bucket is process-wide: two executions share one quota", async () => {
    const c = { n: 0 };
    const flow = flowOf("shared", calls(2, "llm.generate"));
    const app = appFor({
      flow,
      env: { GENUI_LLM_RATE_BURST: "3", GENUI_LLM_RATE_PER_MINUTE: "0.001" },
      effects: (fx) => fx.register("llm.generate", modelEffect(10, c)),
    });
    const a = await app.runtime.start(flow, {}, { executionId: "a" });
    expect((await a.waitForCompletion()).status).toBe("completed"); // 2 of 3
    const b = await app.runtime.start(flow, {}, { executionId: "b" });
    await expect(b.waitForCompletion()).rejects.toMatchObject({ name: "RateLimitExceededError" }); // 3rd ok, 4th refused
    expect(c.n).toBe(3);
    await app.close();
  });

  it("every effect id the rate limit names is one genUI actually registers (no drift)", () => {
    for (const id of ["llm.generate", "llm.refine", "llm.reshape", "agent.model"]) {
      expect(LLM_EFFECT_IDS.has(id)).toBe(true);
    }
    expect(LLM_EFFECT_IDS.has("mcp.invoke")).toBe(false);
  });
});

// ── the kill switch, over a fake table shared by two "replicas" ──────────────

function fakeTable(): { db: KillSwitchDb; rows: Map<string, Record<string, unknown>> } {
  const rows = new Map<string, Record<string, unknown>>();
  const db: KillSwitchDb = {
    async query(text, values = []) {
      if (text.startsWith("SELECT")) return { rows: [...rows.values()] };
      if (text.startsWith("INSERT")) {
        const [scope, key, reason, set_by] = values as string[];
        const row = { scope, key, reason, set_by, set_at: new Date() };
        rows.set(`${scope}/${key}`, row);
        return { rows: [row] };
      }
      const [scope, key] = values as string[];
      return { rows: [], rowCount: rows.delete(`${scope}/${key}`) ? 1 : 0 };
    },
  };
  return { db, rows };
}

describe("the kill switch", () => {
  it("stops one workflow's next effect, not another's, and resume lifts it", async () => {
    const { db } = fakeTable();
    const ks = new PgKillSwitch(db, { ttlMs: 0 });
    const c = { n: 0 };
    const flowA = flowOf("agent-a", calls(2, "llm.generate"));
    const app = appFor({
      flow: flowA,
      killSwitch: ks,
      effects: (fx) => fx.register("llm.generate", modelEffect(10, c)),
    });

    await ks.stop("workflow", "agent-a", "runaway loop", "alice");
    const stopped = await app.runtime.start(flowA, {}, { executionId: "s1" });
    await expect(stopped.waitForCompletion()).rejects.toMatchObject({
      name: "KillSwitchEngagedError",
      scope: "workflow",
      key: "agent-a",
      retryable: false,
    });
    expect(c.n).toBe(0); // refused before the effect, the budget or the rate limit saw it

    expect(await ks.resume("workflow", "agent-a")).toBe(true);
    expect(await ks.resume("workflow", "agent-a")).toBe(false);
    const ok = await app.runtime.start(flowA, {}, { executionId: "s2" });
    expect((await ok.waitForCompletion()).status).toBe("completed");
    await app.close();
  });

  it("a system stop refuses everything", async () => {
    const { db } = fakeTable();
    const ks = new PgKillSwitch(db, { ttlMs: 0 });
    const c = { n: 0 };
    const flow = flowOf("any", calls(1, "llm.generate"));
    const app = appFor({
      flow,
      killSwitch: ks,
      effects: (fx) => fx.register("llm.generate", modelEffect(10, c)),
    });
    await ks.stop("system", "ignored", "maintenance", "alice");
    const h = await app.runtime.start(flow, {}, { executionId: "x" });
    await expect(h.waitForCompletion()).rejects.toMatchObject({ scope: "system" });
    expect(c.n).toBe(0);
    await app.close();
  });

  it("a stop issued on one replica is seen by another within the TTL (shared store)", async () => {
    const { db } = fakeTable();
    let t = 0;
    const a = new PgKillSwitch(db, { ttlMs: 2000, now: () => t });
    const b = new PgKillSwitch(db, { ttlMs: 2000, now: () => t });
    const ctx = { workflowId: "w" } as EffectContext;
    expect(await b.check(ctx)).toBeUndefined(); // b caches "nothing stopped"
    await a.stop("workflow", "w", "r", "alice");
    t = 1000;
    expect(await b.check(ctx)).toBeUndefined(); // still inside b's TTL
    t = 2001;
    expect(await b.check(ctx)).toMatchObject({ scope: "workflow", key: "w", reason: "r" });
    expect(a.scope).toBe("shared");
  });

  it("fails CLOSED when the table is unreadable and the snapshot is too old, and rides out a short blip", async () => {
    let fail = false;
    const { db: inner } = fakeTable();
    const db: KillSwitchDb = {
      query: (text, values) =>
        fail ? Promise.reject(new Error("db down")) : inner.query(text, values),
    };
    let t = 0;
    const ks = new PgKillSwitch(db, { ttlMs: 1000, staleMaxMs: 30_000, now: () => t });
    const ctx = { workflowId: "w" } as EffectContext;
    expect(await ks.check(ctx)).toBeUndefined();
    fail = true;
    t = 5000; // refresh fails, snapshot is 5 s old: keep serving it
    expect(await ks.check(ctx)).toBeUndefined();
    t = 40_000; // snapshot older than staleMaxMs: refuse (loom turns a throw into a system stop)
    await expect(ks.check(ctx)).rejects.toThrow(/db down/);
    const never = new PgKillSwitch(db, { now: () => 0 });
    await expect(never.check(ctx)).rejects.toThrow(/db down/); // never loaded: closed, not open
  });
});

// ── an agent loop that will not stop ─────────────────────────────────────────

describe("a runaway agent loop (agentLoop$ in run-workflow)", () => {
  /** Always asks for another tool call, reporting a large usage each turn. */
  class NeverDone implements LlmProvider {
    calls = 0;
    constructor(private readonly tokens: number) {}
    async complete(_r: LlmRequest): Promise<LlmResponse> {
      this.calls++;
      return {
        content: "",
        stopReason: "tool_use",
        toolCalls: [{ id: `t${this.calls}`, name: "sales.summary", input: {} }],
        usage: { inputTokens: this.tokens, outputTokens: 0 },
      };
    }
  }

  const spec = {
    goal: "x",
    steps: [{ id: "a", kind: "agent", ref: "data-analyst", inputs: { prompt: "revenue?" } }],
  };

  async function runAgent(provider: LlmProvider, env: NodeJS.ProcessEnv = {}) {
    const settings = resolveEnvelope(env);
    const app = defineConfig({
      storage: { kind: "memory" },
      flows: [RunWorkflowFlow],
      execution: {
        envelope: envelopeConfig(settings),
        registerEffects: (fx) =>
          registerAgentLoopEffects(fx, provider, { toolCall: async () => ({ gross_cents: 1 }) }),
      },
    });
    const h = await app.runtime.start(
      RunWorkflowFlow,
      { spec, context: { userId: "u" } },
      { executionId: "agent", principal: { actor: "u" } }
    );
    const done = await h.waitForCompletion();
    const out = (await app.runtime.loadState("agent"))?.variables._output as
      | { ok: boolean; steps: Array<{ error?: string }>; error?: string }
      | undefined;
    await app.close();
    return { done, out };
  }

  it("is stopped by the budget before it exhausts its iterations, and the user message is plain", async () => {
    const provider = new NeverDone(300_000);
    const { out } = await runAgent(provider);
    expect(out?.ok).toBe(false);
    // 300k, 600k (admitted at 300k < 400k), then refused: 2 model calls, not the 5 iterations allowed.
    expect(provider.calls).toBe(2);
    expect(describeRefusal(out?.error)).toMatch(/model budget/);
  });

  it("with the budget off (GENUI_BUDGET_MAX_TOKENS=0) it runs to its iteration cap instead", async () => {
    const provider = new NeverDone(300_000);
    await runAgent(provider, { GENUI_BUDGET_MAX_TOKENS: "0" });
    expect(provider.calls).toBe(5);
  });

  it("a normal two-turn agent answer is untouched by the defaults", async () => {
    let n = 0;
    const provider: LlmProvider = {
      async complete() {
        n++;
        return n === 1
          ? {
              content: "",
              stopReason: "tool_use",
              toolCalls: [{ id: "t1", name: "sales.summary", input: {} }],
              usage: { inputTokens: 9_000, outputTokens: 400 },
            }
          : {
              content: "Revenue was $1.",
              stopReason: "end_turn",
              usage: { inputTokens: 9_800, outputTokens: 600 },
            };
      },
    };
    const { out } = await runAgent(provider);
    expect(out?.ok).toBe(true);
  });
});
