import { retryMiddleware } from "@loom/middleware";

// Cross-cutting effect middleware, applied in order (middleware[0] outermost).
export const middleware = [retryMiddleware({ maxRetries: 2 })];
