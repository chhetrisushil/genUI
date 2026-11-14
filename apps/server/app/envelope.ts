import type { AutonomyEnvelopeOptions } from "@loomwork/app";
import type { EffectContext, EffectMiddleware } from "@loomwork/effect-runtime";
import { QuotaExceededError, llmUsageTokens, rateLimitMiddleware } from "@loomwork/middleware";
import { AGENT_MODEL_TOOL_ID } from "./agents/ids";
import {
  LLM_COMPOSE,
  LLM_GENERATE,
  LLM_INGEST,
  LLM_INTENT,
  LLM_REFINE,
  LLM_REFINE_BP,
  LLM_REPAIR,
  LLM_RESHAPE,
} from "./llm/effects";

// ── The execution envelope (loom R9) ─────────────────────────────────────────
// What a runaway can cost, bounded in four places:
//
//   per-execution token budget   admission control before each model call, so a loop that keeps
//                                re-sending a long transcript is stopped, not just invoiced. TWO
//                                meters feed ONE cap, because loom meters only part of genUI's spend
//                                (see "WHERE SPEND IS SEEN" below).
//   LLM-effect rate limit        a token bucket PER PROCESS on the model effects ONLY. It exists for
//                                the Gemini quota (the free tier is 20 requests/day PER MODEL), which
//                                a per-execution cap cannot protect: ten well-behaved executions
//                                exhaust it just as surely as one runaway. It is a brake, not an
//                                accountant: see the RATE note on what it does not count.
//   spawn limits                 depth and fan-out of capability children, enforced by the child
//                                supervisor (the child is never started; the parent's step fails).
//   kill switch                  an operator stop (killSwitch.ts) — not a limit, a decision.
//
// EVERY REFUSAL IS A FAILED STEP, NEVER A DEGRADE. `FallbackProvider` (llm/offline.ts) falls back to
// the offline provider on a Gemini quota/network error, and it would be easy to extend that to these
// refusals. We deliberately do not. They are raised by middleware OUTSIDE the provider, so the
// provider never sees them, and they are `retryable: false` control-plane decisions:
//   - a kill switch is an operator saying "stop"; answering with a canned dashboard instead would
//     mask the very thing they asked for, and look like success to the caller;
//   - a budget breach means a run is misbehaving; a canned plan on top of it hides the bug;
//   - a rate-limit refusal means the shared quota is spent; the offline plan is a different
//     product (and is recorded as a "degraded" generation only when Gemini itself fails).
// The user gets a clear message instead (`describeRefusal`). loom writes a durable
// SAFETY_BLOCKED / QUOTA_EXCEEDED fact for refusals on its durable path; a refusal on the transient
// (planner) path is a thrown error only, because loom drops the emit there.
//
// WHERE SPEND IS SEEN. loom's budget (`envelope.budget`) is a fold of RESOURCE_METERED events, which a
// DURABLE effect call emits. genUI makes its generate / refine / repair model calls inside
// `ctx.decide` (the planner), which loom runs as `invokeTransient`; there the emit is a no-op ("the
// charge is dropped ... spend made here is invisible to the budget", WorkflowContext.ts), so loom's
// budget admits those calls forever. Durable spend (the agent's `agent.model` turns) is metered by
// loom; planner spend is metered by `transientBudget` below, a genUI-owned per-execution counter on
// the same effects, keyed by the execution id the transient context carries, refusing with the same
// `QuotaExceededError`. Both enforce the SAME cap, each against what it can see.
//
// NOT ENABLED: `security.strict`. It additionally requires `security.executionAuthorizer` (who may
// start/resume/cancel an execution), which genUI does not have — an access-control design of its
// own, out of scope here. Everything strict would default on that we want is set explicitly below.

/** Every effect that is one upstream model request (the rate limit applies to these and no others). */
export const LLM_EFFECT_IDS: ReadonlySet<string> = new Set([
  LLM_GENERATE,
  LLM_INGEST,
  LLM_REFINE_BP,
  LLM_INTENT,
  LLM_COMPOSE,
  LLM_REFINE,
  LLM_REPAIR,
  LLM_RESHAPE,
  AGENT_MODEL_TOOL_ID,
]);

/**
 * Read a non-negative number from the environment. Unset or empty gives the fallback; anything
 * else that is not a finite number >= 0 THROWS at boot, naming the variable. A silent fallback
 * would turn a typo (`GENUI_BUDGET_MAX_TOKENS=4OOk`) into a limit the operator believes is set.
 */
function numberEnv(name: string, fallback: number, source: NodeJS.ProcessEnv): number {
  const raw = source[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(
      `${name} must be a number >= 0 (got "${raw}"); 0 disables it. See docs/configuration.md.`
    );
  }
  return n;
}

/**
 * The defaults, and why each is the size it is.
 *
 * TOKENS. Metering counts what the provider REPORTS (input + output, thinking folded into output) per
 * model call. One call is bounded by `maxOutputTokens` 16384 plus a prompt of roughly 8-15k (system
 * + widget catalogue + tool docs), so ~30k at the very worst. The heaviest legitimate runs:
 *   - generate / refine (the planner: `llm.generate` / `llm.refine`, then `llm.repair` on drift): up
 *     to ~6 calls (the first plus two "your previous reply was invalid" retries, a drift repair and
 *     its retries) = ~180k worst case, ~40-60k typical;
 *   - the data-analyst agent: GENUI_AGENT_MAX_ITERATIONS (5) turns, each re-sending a growing
 *     transcript = ~100k worst case.
 * 400k leaves >2x headroom over the worst legitimate case and still stops a loop within a few calls of
 * going wrong (admission control: the call that crosses it completes, the NEXT one is refused).
 *
 * THE CAP IS PER EXECUTION, NOT PER USER REQUEST. Every capability child is its own execution and
 * gets a fresh allowance; loom has no way for a child to inherit its parent's remaining budget (its
 * `perAgent`/`perTenant` budgets are cumulative since process start, with no reset, so they cannot
 * express "per run"). A run-workflow spec holds at most 20 steps (`WorkflowSpecSchema`), so the
 * outer bound on one request is 20 x the cap (~8M tokens at the default). The per-execution cap
 * bounds a runaway INSIDE one execution; the rate limit and the step cap bound a run of them.
 * Planner spend is held in memory, so a process restart mid-run forgets it (the cap restarts).
 *
 * RATE. A burst of 30 model requests refilling at 60/minute (1/s), PER PROCESS. A generate is ~2-6
 * requests, so this carries several concurrent users without ever being felt, while a runaway
 * tool-loop is capped at ~1 request/second. What it does and does not count:
 *   - it counts requests that reach the `llm.*` / `agent.model` effect, including loom's retry
 *     attempts of that effect (it sits inside the retry);
 *   - it does NOT count the provider's own internal 429/503 backoff re-requests, which happen below
 *     the effect and are invisible here, so actual upstream requests can exceed the bucket;
 *   - it is per process: N replicas hold N independent buckets and together allow N times the
 *     configured rate (with GENUI_CLUSTER=1, divide the setting by the replica count);
 *   - it is not a daily quota. On the Gemini FREE tier (20/day/model) the defaults are far too
 *     loose: GENUI_LLM_RATE_BURST=15 and GENUI_LLM_RATE_PER_MINUTE=0.014 (~20/day) make a single
 *     process refuse before Google does, but they do not account for the provider's retries or for
 *     other replicas.
 * Not applied to the offline provider, which has no upstream to protect.
 *
 * SPAWN. Root = depth 0, a capability child = 1; no capability spawns grandchildren today, so 2 leaves
 * one level of slack. Fan-out bounds one `awaitChildren`/`awaitAll` group (run-workflow uses sequential
 * `awaitChild`, i.e. 1); 8 is a ceiling on future use, not a current need. The spec itself is capped at
 * 20 steps (`WorkflowSpecSchema`), which bounds children per run.
 */
export const ENVELOPE_DEFAULTS = {
  maxTokens: 400_000,
  rateBurst: 30,
  ratePerMinute: 60,
  spawnMaxDepth: 2,
  spawnMaxFanOut: 8,
} as const;

export interface EnvelopeSettings {
  /** Per-execution token ceiling; undefined = off. */
  maxTokens: number | undefined;
  /** LLM request token bucket; undefined = off. */
  rate: { burst: number; perMinute: number } | undefined;
  spawn: { maxDepth: number | false; maxFanOut: number | false };
}

/** Resolve the envelope from the environment (pure over `source`, so it is testable). */
export function resolveEnvelope(
  source: NodeJS.ProcessEnv = process.env,
  opts: { offline?: boolean } = {}
): EnvelopeSettings {
  const maxTokens = numberEnv("GENUI_BUDGET_MAX_TOKENS", ENVELOPE_DEFAULTS.maxTokens, source);
  const burst = numberEnv("GENUI_LLM_RATE_BURST", ENVELOPE_DEFAULTS.rateBurst, source);
  const perMinute = numberEnv("GENUI_LLM_RATE_PER_MINUTE", ENVELOPE_DEFAULTS.ratePerMinute, source);
  const depth = numberEnv("GENUI_SPAWN_MAX_DEPTH", ENVELOPE_DEFAULTS.spawnMaxDepth, source);
  const fanOut = numberEnv("GENUI_SPAWN_MAX_FANOUT", ENVELOPE_DEFAULTS.spawnMaxFanOut, source);
  if (burst > 0 && !Number.isInteger(burst)) {
    throw new Error(`GENUI_LLM_RATE_BURST must be a whole number (got ${burst}).`);
  }
  for (const [name, v] of [
    ["GENUI_SPAWN_MAX_DEPTH", depth],
    ["GENUI_SPAWN_MAX_FANOUT", fanOut],
  ] as const) {
    if (!Number.isInteger(v)) throw new Error(`${name} must be a whole number (got ${v}).`);
  }
  // Either half at 0 turns the bucket off: a bucket with no capacity or no refill is a refusal
  // of everything, which is a kill switch, not a rate limit.
  const rateOn = burst > 0 && perMinute > 0 && opts.offline !== true;
  return {
    maxTokens: maxTokens > 0 ? maxTokens : undefined,
    rate: rateOn ? { burst, perMinute } : undefined,
    spawn: { maxDepth: depth > 0 ? depth : false, maxFanOut: fanOut > 0 ? fanOut : false },
  };
}

/** The `execution.envelope` value for `defineConfig` (budget + spawn; the rate limit is {@link llmRateLimit}). */
export function envelopeConfig(settings: EnvelopeSettings): AutonomyEnvelopeOptions {
  return {
    spawn: settings.spawn,
    // `budget: false` rather than an empty object when off, so loom installs no metering at all.
    budget:
      settings.maxTokens === undefined
        ? false
        : { perExecution: { maxTokens: settings.maxTokens } },
  };
}

/**
 * Loom's token bucket, restricted to the model effects.
 *
 * `envelope.rateLimit` would meter EVERY effect, and genUI's non-model effects are bursty by design (a
 * hydration fans out an `mcp.invoke` per widget, a reshape batch evaluates a script per widget): a
 * bucket sized for the quota would refuse a normal page load. So the filter lives here and
 * `envelope.rateLimit` stays unset. One global bucket (`scope: "global"`) because the thing being
 * protected, the API key's quota, is global too.
 */
export function llmRateLimit(
  rate: { burst: number; perMinute: number },
  clock?: () => number
): EffectMiddleware {
  const bucket = rateLimitMiddleware({
    capacity: rate.burst,
    refillPerSecond: rate.perMinute / 60,
    scope: "global",
    ...(clock !== undefined && { clock }),
  });
  return (ctx: EffectContext, input: unknown, next: () => Promise<unknown>) =>
    ctx.toolId !== undefined && LLM_EFFECT_IDS.has(ctx.toolId) ? bucket(ctx, input, next) : next();
}

/**
 * Per-execution token meter for the model calls loom's budget cannot see (the planner's, made inside
 * `ctx.decide` via `invokeTransient`; see "WHERE SPEND IS SEEN" above).
 *
 * It acts only on a model effect carrying a `decide:` `callKey` (loom stamps that on exactly the
 * decider-scope transient path), so a durable `agent.model` call, already metered by loom, is not
 * counted twice. Admission control like loom's: refuse when what this execution has spent already
 * reaches the cap, else run and add what the provider reported. `ctx.resources.tokens` (the durable
 * fold loom hands the transient context) is added to the planner's own total so one execution that
 * does both is bounded by one cap.
 *
 * Parallel `decide` calls inside one execution are all admitted before any of them charges (the counter
 * moves when a call FINISHES), so the overshoot past the cap can be up to N calls wide. That is the
 * documented shape of admission control, here as in loom's own budget.
 *
 * Bounded memory: at most `maxExecutions` live counters, least recently used evicted (an evicted
 * execution starts over, which can only err toward permitting). Failed calls report no usage and are
 * not counted, same as loom's.
 */
export function transientBudget(
  maxTokens: number,
  opts: { maxExecutions?: number } = {}
): EffectMiddleware {
  const maxExecutions = opts.maxExecutions ?? 10_000;
  const spent = new Map<string, number>();
  return async (ctx: EffectContext, _input: unknown, next: () => Promise<unknown>) => {
    const isPlannerCall =
      ctx.toolId !== undefined &&
      LLM_EFFECT_IDS.has(ctx.toolId) &&
      ctx.callKey?.startsWith("decide:") === true;
    if (!isPlannerCall) return next();
    const used = (spent.get(ctx.executionId) ?? 0) + (ctx.resources?.tokens ?? 0);
    if (used >= maxTokens) {
      throw new QuotaExceededError(`execution budget exceeded (${ctx.executionId})`);
    }
    const out = await next();
    const prior = spent.get(ctx.executionId) ?? 0;
    spent.delete(ctx.executionId);
    spent.set(ctx.executionId, prior + llmUsageTokens(out));
    if (spent.size > maxExecutions) {
      const oldest = spent.keys().next().value;
      if (oldest !== undefined) spent.delete(oldest);
    }
    return out;
  };
}
