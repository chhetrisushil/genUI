import { TypedFailure } from "@loomwork/core";
import { retryMiddleware } from "@loomwork/middleware";
import { llmRateLimit, resolveEnvelope, transientBudget } from "./envelope";
import { isClientHttpError, isQuotaError } from "./llm/provider";
import { PROFILE_ENABLED, effectProfiler } from "./profile";
import { offlineForced } from "./wiring";

/**
 * The execution envelope in force (token budget, LLM rate limit, spawn limits), from the environment.
 * The rate limit is off when the offline provider is serving: there is no upstream quota to protect,
 * and a hermetic suite generating dashboards back to back must not trip a bucket sized for Gemini.
 */
export const ENVELOPE = resolveEnvelope(process.env, { offline: offlineForced });

// Cross-cutting effect middleware, applied in order (middleware[0] outermost).
// Retry transient effect failures (MCP hiccups, etc.) but NOT:
//  - TypedFailure (a declared domain outcome — deterministic, not transient)
//  - LlmQuotaError (the Gemini provider already backed off honoring Retry-After;
//    retrying here would just burn more quota — the FallbackProvider handles it)
//  - a model-API 3xx/4xx (LlmHttpError: a refused key or a malformed request
//    gets the same answer every time)
//  - anything marked `retryable: false` (loom's control-plane refusals)
// ORDER, outermost first, as loom composes it with this list:
//   kill switch -> secret redaction -> envelope budget -> [this list: profiler, planner budget, retry, LLM rate limit] -> effect
//  - The kill switch and the budget sit OUTSIDE everything here (loom places them): a stopped or
//    over-budget effect is refused before it is timed, retried or rate-counted, and is never retried
//    (both errors carry `retryable: false`).
//  - The LLM rate limit sits INSIDE the retry on purpose: every retry attempt of the effect is another
//    request that spends the provider's quota, so outside the retry it would under-count exactly when
//    Gemini is struggling. (It still cannot see the provider's own internal backoff re-requests.) A refusal there is
//    `retryable: false`, so the retry does not loop on it (the predicate below restates that).
// The timer is OUTERMOST so it measures what an effect actually costs the caller —
// retries included. Inside the retry it would report the mean duration of one attempt
// and hide the very thing worth seeing: an effect that is slow because it keeps failing.
export const middleware = [
  ...(PROFILE_ENABLED ? [effectProfiler.middleware] : []),
  // The budget for the planner's model calls (loom's own cannot see them; see envelope.ts). Outside
  // the retry: one admission check per logical call, and a refusal is never retried.
  ...(ENVELOPE.maxTokens !== undefined ? [transientBudget(ENVELOPE.maxTokens)] : []),
  retryMiddleware({
    maxRetries: 2,
    isRetryable: (err) =>
      !(err instanceof TypedFailure) &&
      !isQuotaError(err) &&
      !isClientHttpError(err) &&
      // loom's own default honours this mark (R9: a kill-switch / rate-limit / spawn
      // refusal is a decision, and retrying repeats it). A custom predicate replaces
      // that default, so it has to be restated here or genUI silently retries them.
      (err as { retryable?: unknown } | null)?.retryable !== false,
  }),
  ...(ENVELOPE.rate !== undefined ? [llmRateLimit(ENVELOPE.rate)] : []),
];
