import { defineConfig } from "@loom/app";
import type { EffectRuntime } from "@loom/effect-runtime";
import { ProfilingEventStore } from "@loom/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loom/orchestration";
import { registerMcpInvoke } from "@loom/plugin-mcp";
import { PostgresTimerStore, postgresStorage } from "@loom/plugin-postgres";
import { registerSandboxEval } from "@loom/plugin-sandbox";
import { registerAgentRunEffect } from "./agents/execute";
import { DELEGATION_SECRET, capabilityAuthorizer } from "./capabilities/authz";
import { capabilityChildFlows } from "./capabilities/registry";
import { onLoomEvent } from "./http/progress";
import { notifyExecution } from "./http/settle";
import { approvalAuthenticator } from "./human/approvalGrant";
import { registerLlmEffects } from "./llm/effects";
import {
  flowModules,
  projectionModules,
  scheduleModules,
  skillModules,
  toolModules,
} from "./loom.gen";
import { middleware } from "./middleware";
import { PROFILE_ENABLED, bindWriteProfiler } from "./profile";
import { env, loomDb } from "./store/db";
import { handleAgentSurfacePatch } from "./surface/agentSurface";
import { SANDBOX_LIMITS, agentLlm, llm, mcpClient, scripts } from "./wiring";

// The composition root: durable Postgres event log (branching on, for forks
// and time-travel), durable timers (the tool-watch cron), and the four effect
// families — MCP dynamic dispatch (schema-hash pinned), QuickJS sandbox for
// reshape scripts, live Gemini, plus retry middleware.
//
// The registered EffectRuntime, captured so the read path (hydration) can invoke
// mcp.invoke / sandbox.eval effects TRANSIENTLY — outside a durable execution,
// with no event-log writes (loom's prescribed pattern for reads; see
// hydrate/transient.ts). Set synchronously inside defineConfig's execution.registerEffects.
export let effectRuntime: EffectRuntime | undefined;

// Child-workflow supervision (@loom/orchestration): run-workflow's capability
// steps call awaitChild, which records a spawn intent + suspends the parent; the
// supervisor turns those into child executions and resumes the parent with each
// child's output. It needs `app.runtime`, which defineConfig creates — so it is
// assigned just below, and observability.onEvent reads it by closure. Safe: no event fires
// before defineConfig returns.
// biome-ignore lint/style/useConst: declared here, assigned once below after defineConfig(); onEvent reads it by closure.
let childSupervisor: ChildSupervisor | undefined;

// Durable storage, with the event store wrapped so every append is timed. The wrapper
// is what makes ADR 0065's gate-1 question answerable from real traffic rather than
// intuition — see profile.ts. GENUI_PROFILE=0 leaves the raw store in place, so the
// instrumentation is genuinely absent rather than merely unreported.
//
// One pool for every loom store — built by loom's own `postgresPool` so it survives
// the `link:` boundary; see the note in store/db.ts for why that detail is load-bearing.
const storage = postgresStorage({ url: loomDb, branching: true });
const eventStore = PROFILE_ENABLED ? new ProfilingEventStore(storage.eventStore) : undefined;
if (eventStore !== undefined) bindWriteProfiler(eventStore);

// NOTE: main.ts runs migratePostgresStores BEFORE importing this module.
export const app = defineConfig({
  storage: eventStore !== undefined ? { ...storage, eventStore } : storage,
  // Determinism gate: loom analyzes every registered flow for nondeterminism
  // (Date.now/Math.random leaking into recorded steps) and loop-identity issues,
  // warning at boot. "warn" surfaces findings without failing startup — durable
  // replay depends on deterministic flows, so regressions get caught early.
  checks: { verify: "warn" },
  security: {
    // K12.2 — authenticate the resume that settles a promotion gate, so "who
    // approved" is a durable APPROVAL_GRANTED fact rather than a claim
    // reconstructed from the votes table. Returns "not-applicable" for the form
    // gates that make up most of our resumes, so they are unaffected.
    resumeAuthenticator: approvalAuthenticator,
    // K2 + K12.4 — the protection ring. Least privilege per flow, with a
    // capability child confined to the subset its parent conferred. The grant
    // table is cross-checked against ADR 0086 reach analysis in grants.test.ts,
    // so it cannot drift away from what the flows actually invoke.
    authorizer: capabilityAuthorizer(),
  },
  flowModules,
  // Agents are invoked as run-workflow "agent" steps (via the agent.run effect),
  // not through A2A/A2UI, so their definitions are NOT passed to defineConfig —
  // doing so with neither flag enabled only emits an "unwired" boot warning.
  toolModules,
  skillModules,
  projectionModules,
  scheduleModules,
  timers: {
    // The same pool: the timer poll used to open its own, so it competed for
    // connections against a budget nobody had counted it into.
    store: new PostgresTimerStore(loomDb),
    pollMs: 2000,
  },
  execution: {
    effectMiddleware: middleware,
    registerEffects: (fx) => {
      effectRuntime = fx; // captured for the transient (non-durable) read path
      // toolsTtlMs 0: re-list per invoke batch so backend deploys are observed
      // immediately (single-flight dedupes the refresh inside a fan-out).
      registerMcpInvoke(mcpClient, fx, { server: "genui-domain", toolsTtlMs: 0 });
      // Assert explicit resource limits rather than relying on plugin defaults —
      // an LLM-authored reshape script is untrusted input. QuickJS already
      // isolates host globals; these bound memory, CPU (interrupt ticks),
      // wall-clock, and emitted output so a runaway/memory-bomb script can't wedge
      // a hydration or bloat the event log. See SANDBOX_LIMITS for the reasoning.
      registerSandboxEval(fx, scripts, { limits: SANDBOX_LIMITS });
      registerLlmEffects(fx, llm);
      // ReAct agents (run-workflow "agent" steps) dispatch to this effect. `agentLlm`
      // is the agent-tuned Gemini (capped thinking budget + tighter deadline); per-run
      // tool adapters inject __user. maxIterations is env-tunable (default 5).
      const maxIterations = Number(env("GENUI_AGENT_MAX_ITERATIONS", "5"));
      registerAgentRunEffect(fx, agentLlm, { maxIterations });
    },
  },
  observability: {
    onEvent: (event) => {
      onLoomEvent(event);
      childSupervisor?.onEvent(event);
      notifyExecution(event.executionId, event.eventType);
      // Emitter bridge: fold an agent-authored A2UI surface patch into genUI's
      // durable per-dashboard store + broadcast it. A no-op for every non-agent
      // surface event, so the common path stays cheap.
      void handleAgentSurfacePatch(event);
    },
  },
});

// Wire the supervisor now that the runtime exists. Capability flows are already
// registered via flowModules; this map only lets the supervisor look up which
// RegisteredFlow to start for a recorded child flowId.
childSupervisor = superviseChildren({
  runtime: app.runtime,
  flows: capabilityChildFlows(),
  // K12.4 — mint the child's delegated grant at start time, bound to its own
  // execution id. The signed token is never written to the log (an append-only,
  // archived log is the wrong place for a bearer credential); the log records the
  // conferred subset and the mint is re-derived on recovery.
  delegation: { secret: DELEGATION_SECRET },
  onError: (err) => console.error(`[genui] child supervision: ${String(err).slice(0, 200)}`),
});
