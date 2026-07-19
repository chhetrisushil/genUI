import { defineConfig } from "@loom/app";
import { registerMcpInvoke } from "@loom/plugin-mcp";
import { PostgresTimerStore, postgresStorage } from "@loom/plugin-postgres";
import { registerSandboxEval } from "@loom/plugin-sandbox";
import {
  agentModules,
  flowModules,
  projectionModules,
  scheduleModules,
  skillModules,
  toolModules,
} from "./loom.gen";
import { middleware } from "./middleware";
import { registerLlmEffects } from "./llm/effects";
import { onLoomEvent } from "./http/progress";
import { LOOM_DB_URL } from "./store/db";
import { gemini, mcpClient, scripts } from "./wiring";

// The composition root: durable Postgres event log (branching on, for forks
// and time-travel), durable timers (the tool-watch cron), and the four effect
// families — MCP dynamic dispatch (schema-hash pinned), QuickJS sandbox for
// reshape scripts, live Gemini, plus retry middleware.
//
// NOTE: main.ts runs migratePostgresStores BEFORE importing this module.
export const app = defineConfig({
  storage: postgresStorage({ url: LOOM_DB_URL, branching: true }),
  flowModules,
  agentModules,
  toolModules,
  skillModules,
  projectionModules,
  scheduleModules,
  effectMiddleware: middleware,
  timers: {
    store: new PostgresTimerStore(LOOM_DB_URL),
    pollMs: 2000,
  },
  registerEffects: (fx) => {
    // toolsTtlMs 0: re-list per invoke batch so backend deploys are observed
    // immediately (single-flight dedupes the refresh inside a fan-out).
    registerMcpInvoke(mcpClient, fx, { server: "genui-domain", toolsTtlMs: 0 });
    registerSandboxEval(fx, scripts);
    registerLlmEffects(fx, gemini);
  },
  onEvent: onLoomEvent,
});
