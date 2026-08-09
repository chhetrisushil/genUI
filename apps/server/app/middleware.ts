import { TypedFailure } from "@loom/core";
import { retryMiddleware } from "@loom/middleware";
import { isQuotaError } from "./llm/provider";
import { PROFILE_ENABLED, effectProfiler } from "./profile";

// Cross-cutting effect middleware, applied in order (middleware[0] outermost).
// Retry transient effect failures (MCP hiccups, etc.) but NOT:
//  - TypedFailure (a declared domain outcome — deterministic, not transient)
//  - LlmQuotaError (the Gemini provider already backed off honoring Retry-After;
//    retrying here would just burn more quota — the FallbackProvider handles it)
// The timer is OUTERMOST so it measures what an effect actually costs the caller —
// retries included. Inside the retry it would report the mean duration of one attempt
// and hide the very thing worth seeing: an effect that is slow because it keeps failing.
export const middleware = [
  ...(PROFILE_ENABLED ? [effectProfiler.middleware] : []),
  retryMiddleware({
    maxRetries: 2,
    isRetryable: (err) => !(err instanceof TypedFailure) && !isQuotaError(err),
  }),
];
