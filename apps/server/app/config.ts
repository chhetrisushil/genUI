import { defineConfig } from "@loom/app";
import { registerMcpInvoke } from "@loom/plugin-mcp";
import { PostgresTimerStore, postgresStorage } from "@loom/plugin-postgres";
import { registerSandboxEval } from "@loom/plugin-sandbox";
import type { EffectRuntime } from "@loom/effect-runtime";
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
import { llm, mcpClient, scripts } from "./wiring";

// The composition root: durable Postgres event log (branching on, for forks
// and time-travel), durable timers (the tool-watch cron), and the four effect
// families — MCP dynamic dispatch (schema-hash pinned), QuickJS sandbox for
// reshape scripts, live Gemini, plus retry middleware.
//
// The registered EffectRuntime, captured so the read path (hydration) can invoke
// mcp.invoke / sandbox.eval effects TRANSIENTLY — outside a durable execution,
// with no event-log writes (loom's prescribed pattern for reads; see
// hydrate/transient.ts). Set synchronously inside defineConfig's registerEffects.
export let effectRuntime: EffectRuntime | undefined;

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
    effectRuntime = fx; // captured for the transient (non-durable) read path
    // toolsTtlMs 0: re-list per invoke batch so backend deploys are observed
    // immediately (single-flight dedupes the refresh inside a fan-out).
    registerMcpInvoke(mcpClient, fx, { server: "genui-domain", toolsTtlMs: 0 });
    // Assert explicit resource limits rather than relying on plugin defaults —
    // an LLM-authored reshape script is untrusted input. QuickJS already
    // isolates host globals; these bound memory, CPU (interrupt ticks), and
    // wall-clock so a runaway/memory-bomb script can't wedge a hydration.
    registerSandboxEval(fx, scripts, {
      limits: { memoryBytes: 32 * 1024 * 1024, interruptBudget: 10_000, wallClockMs: 2_000 },
    });
    registerLlmEffects(fx, llm);
  },
  onEvent: onLoomEvent,
});
