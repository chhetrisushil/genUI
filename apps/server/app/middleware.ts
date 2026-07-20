import { TypedFailure } from "@loom/core";
import { retryMiddleware } from "@loom/middleware";
import { isQuotaError } from "./llm/provider";

// Cross-cutting effect middleware, applied in order (middleware[0] outermost).
// Retry transient effect failures (MCP hiccups, etc.) but NOT:
//  - TypedFailure (a declared domain outcome — deterministic, not transient)
//  - LlmQuotaError (the Gemini provider already backed off honoring Retry-After;
//    retrying here would just burn more quota — the FallbackProvider handles it)
export const middleware = [
  retryMiddleware({
    maxRetries: 2,
    isRetryable: (err) => !(err instanceof TypedFailure) && !isQuotaError(err),
  }),
];
