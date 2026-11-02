import { msg } from "@genui/i18n";
import type { AutonomyEnvelopeOptions } from "@loom/app";
import type { EffectContext, EffectMiddleware } from "@loom/effect-runtime";
import { rateLimitMiddleware } from "@loom/middleware";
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
//   per-execution token budget   admission control before each effect (loom's `nestedBudgetMiddleware`
//                                over the durable fold), so a loop that keeps re-sending a long
//                                transcript is stopped, not just invoiced.
//   LLM-effect rate limit        a process-wide token bucket on the model effects ONLY. It exists for
//                                the Gemini quota (the free tier is 20 requests/day PER MODEL), which
//                                a per-execution cap cannot protect: ten well-behaved executions
//                                exhaust it just as surely as one runaway.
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
// The user gets a clear message instead (`describeRefusal`), and the audit trail gets a durable
// SAFETY_BLOCKED / QUOTA_EXCEEDED fact written by loom.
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
 * model effect. One call is bounded by `maxOutputTokens` 16384 plus a prompt of roughly 8-15k (system
 * + widget catalogue + tool docs), so ~30k at the very worst. The heaviest legitimate runs:
 *   - generate / refine: up to ~6 model calls (compose + two "your previous reply was invalid" retries
 *     + a drift repair + a reshape) = ~180k worst case, ~40-60k typical;
 *   - the data-analyst agent: GENUI_AGENT_MAX_ITERATIONS (5) turns, each re-sending a growing
 *     transcript = ~100k worst case.
 * 400k leaves >2x headroom over the worst legitimate case and still stops a loop within a few calls of
 * going wrong (admission control: the run that crosses it finishes its current call, the NEXT effect
 * is refused). Each capability child is its own execution with its own budget.
 *
 * RATE. A burst of 30 model requests refilling at 60/minute (1/s), process-wide, counted per upstream
 * attempt (it sits inside the retry). A generate is ~2-6 requests, so this carries several concurrent
 * users without ever being felt, while a runaway tool-loop is capped at ~1 request/second. On the
 * Gemini FREE tier (20/day/model) these defaults are far too loose: set GENUI_LLM_RATE_BURST=15 and
 * GENUI_LLM_RATE_PER_MINUTE=0.014 (~20/day) to refuse before Google does. Not applied to the offline
 * provider, which has no upstream to protect.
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
 * A user-facing sentence for a control-plane refusal, or `undefined` when `text` is not one.
 *
 * A refusal travels as a failed step whose message loom wrote for an operator ("Quota exceeded:
 * execution budget exceeded (wf-ab12)"), possibly wrapped by a parent flow's own text. This maps it
 * to something a person can act on, without leaking ids. It matches on message text because by the
 * time it reaches `UserFacingError` it is a string that has crossed a flow boundary. The sentences
 * are `msg()` catalogue keys, translated at the HTTP boundary like every other UserFacingError.
 */
export function describeRefusal(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  if (/stopped:|kill-switch/i.test(text)) {
    return msg("This feature has been paused by an administrator. Try again later.");
  }
  if (/rate limit exceeded/i.test(text)) {
    return msg("The model is receiving too many requests right now. Try again in a moment.");
  }
  if (/budget exceeded|Quota exceeded: /.test(text)) {
    return msg(
      "This request used more of the model budget than one run is allowed, so it was stopped. Try a simpler request."
    );
  }
  if (/spawn limit exceeded/i.test(text)) {
    return msg("This workflow needs more nested steps than one run is allowed, so it was stopped.");
  }
  return undefined;
}

/** The message a failed run shows its user: the refusal's plain sentence, else the run's own error. */
export function failureMessage(error: string | undefined, fallback: string): string {
  return describeRefusal(error) ?? error ?? fallback;
}
