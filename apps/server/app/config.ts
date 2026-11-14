import { defineConfig } from "@loomwork/app";
import type { EffectRuntime } from "@loomwork/effect-runtime";
import { ProfilingEventStore } from "@loomwork/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { registerMcpInvoke } from "@loomwork/plugin-mcp";
import { PostgresLeaseStore, PostgresTimerStore, postgresStorage } from "@loomwork/plugin-postgres";
import type { SandboxEvalEffect } from "@loomwork/plugin-sandbox";
import { registerSandboxEval } from "@loomwork/plugin-sandbox";
import { registerAgentLoopEffects } from "./agents/loop";
import { DELEGATION_SECRET, capabilityAuthorizer } from "./capabilities/authz";
import { capabilityChildFlows } from "./capabilities/registry";
import { envelopeConfig } from "./envelope";
import { EFFECT_CLASSES } from "./flows/declare";
import { onLoomEvent } from "./http/progress";
import { notifyExecution } from "./http/settle";
import { approvalAuthenticator } from "./human/approvalGrant";
import { killSwitch } from "./killSwitch";
import { registerLlmEffects } from "./llm/effects";
import {
  flowModules,
  projectionModules,
  scheduleModules,
  skillModules,
  toolModules,
} from "./loom.gen";
import { ENVELOPE, middleware } from "./middleware";
import { bindPlannerRuntime } from "./planner/instance";
import { PROFILE_ENABLED, bindWriteProfiler } from "./profile";
import { approvalEvidencePin } from "./retention";
import { appDb, env, loomDb } from "./store/db";
import { INSTANCE_ID } from "./store/instance";
import { postgresApprovalOwnsExecution } from "./store/retentionStore";
import { handleAgentSurfacePatch } from "./surface/agentSurface";
import { VERIFY_REACH } from "./verifyReach";
import { SANDBOX_LIMITS, SANDBOX_WORKERS, agentLlm, llm, mcpClient, scripts } from "./wiring";

// The composition root: durable Postgres event log (branching on, for forks
// and time-travel), durable timers (the tool-watch cron), and the four effect
// families — MCP dynamic dispatch (schema-hash pinned), QuickJS sandbox for
// reshape scripts, live Gemini, plus retry middleware.
//
// The registered EffectRuntime, captured so the read path (hydration) can invoke
// mcp.invoke / sandbox.eval effects TRANSIENTLY — outside a durable execution,
// with no event-log writes (loom's prescribed pattern for reads; see serveDashboard in
// hydrate/split.ts). Set synchronously inside defineConfig's execution.registerEffects.
export let effectRuntime: EffectRuntime | undefined;

// The sandbox executor, captured for its lifecycle: `warm()` at boot spawns the
// worker threads and compiles QuickJS on each, so no request pays that; `close()`
// on shutdown ends them. Both live in main.ts — registerEffects is synchronous,
// and nothing here should spawn a thread merely because a module was imported.
// biome-ignore lint/style/useConst: assigned inside defineConfig's registerEffects, read by main.ts.
export let sandbox: SandboxEvalEffect | undefined;

// Child-workflow supervision (@loomwork/orchestration): run-workflow's capability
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
  durability: {
    // Retention (retention.ts) is OFF unless GENUI_RETENTION_TTL is set, and nothing here schedules it:
    // `app.lifecycle` only carries what retention must never delete. loom's `pinParkedChildren` is added
    // by `app.supervise` below. `pinned` is consulted only for an execution that is otherwise eligible.
    // Compaction is deliberately NOT configured (no `pinnedEventTypes`, never called): see
    // docs/operations.md "Retention".
    retention: {
      // Approval gates: their APPROVAL_GRANTED is the durable record of who approved a promotion.
      pinned: approvalEvidencePin(postgresApprovalOwnsExecution(appDb)),
    },
    heartbeat: {
      // Heartbeat leases (loom ADR 0130 D11) are ON by default on the `postgresStorage` preset's
      // co-located lease store; this block only PINS the one choice genUI makes about them, so a
      // loom default change cannot silently move it.
      //
      // `acquire: "lazy"` — a fresh run takes its lease only after ~10 s (resume, restore,
      // successors and timer fires lease eagerly). Why not "eager":
      //  - Cost. loom measured eager at 25-30% no-op overhead on Postgres (a lease write plus a
      //    delete per run). genUI's runs include many SHORT ones — dashboard hydration starts one per
      //    view and finishes in well under 10 s — so lazy makes the
      //    bulk of them cost the lease store nothing, while eager would add two writes to the hot
      //    read path to protect almost none of them.
      //  - What eager would buy is small. Runs longer than 10 s (generation, agent loops, the ones
      //    worth protecting) are leased either way. The only runs eager adds evidence for are
      //    drivers that die INSIDE their first 10 s: the orphan sweep (orphans.ts) cancels those on
      //    its staleness rule (GENUI_ORPHAN_STALE_MS) instead of at lease expiry — late, never
      //    wrong, and the same outcome as before leases existed. A lease-less run is never READ as
      //    live, so a run that is silently live in that window is vetoed by nothing — but it is
      //    also < 10 s old, far inside the staleness threshold, so it cannot be claimed.
      //  - The wrong-claim risk (cancelling a slow LIVE run) lives in long runs, which are leased.
      // Flip to "eager" if the no-lease band shows up in `pnpm loom:census` as a real population of
      // long-lived stuck runs; `pnpm loom:doctor` reports the active mode.
      acquire: "lazy",
    },
  },
  // Determinism gate: loom analyzes every registered flow for nondeterminism
  // (Date.now/Math.random leaking into recorded steps), loop-identity issues and
  // suspension safety, reporting at boot.
  //
  // STRICT IN CI, ADVISORY IN PRODUCTION. "warn" alone means a finding can sit in
  // the log unnoticed indefinitely — which is exactly what happened to the K12
  // suspension-safety error until loom's reach analysis made it fire. "error"
  // everywhere is the wrong correction: a finding is a reason to stop a DEPLOY,
  // not to refuse to boot a replica that is already carrying traffic, and the
  // rules gain new checks whenever loom is upgraded.
  //
  // So CI sets GENUI_VERIFY_STRICT=1 and fails the build; a running server logs
  // and serves. Both read the same rules over the same flows.
  checks: {
    // Structural flow-graph validation: a declared step whose toolId has no
    // registered effect would throw "No effect registered" the moment it was
    // reached. Worth switching on only now — with `steps: []` everywhere it had
    // nothing to inspect. Same gate as `verify`: fatal in CI, advisory in a
    // running server.
    validate: process.env.GENUI_VERIFY_STRICT === "1" ? "error" : "warn",
    verify: {
      mode: process.env.GENUI_VERIFY_STRICT === "1" ? "error" : "warn",
      // EF (ADR 0084) — the vocabulary turns the effect-class rule on. It was a
      // no-op until the flows declared what they reach: loom derives a flow's
      // effect set from `FlowDefinition.steps`, and ours were all empty, so the
      // rule reported clean over flows it had never examined.
      effectClasses: EFFECT_CLASSES,
      // L32/L36 — what each place a flow hands its `ctx` to reaches (the planner, the agent loop,
      // fan-out, child orchestration, genUI's fold). Without it every hand-off is an unresolved
      // warn and the tools behind it are never checked against FLOW_GRANTS. See verifyReach.ts.
      reach: VERIFY_REACH,
    },
  },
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
    // R9 — the operator kill switch, consulted before every effect. Postgres-backed so a stop
    // reaches every replica; engaged through POST /api/admin/kill-switch/stop. See killSwitch.ts.
    killSwitch,
    // `strict` is deliberately NOT enabled. It would also demand `security.executionAuthorizer`
    // (who may start, resume or cancel an execution) — an access-control design genUI does not
    // have and that is out of scope for the envelope. What strict would default on that we want
    // (per-execution budget, spawn limits, kill switch) is configured explicitly instead.
  },
  flowModules,
  // Agents are invoked as run-workflow "agent" steps (the loop runs in its runner),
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
    // Ownership before a wake (loom #380). `TimerStore.due()` has no claim, so
    // under GENUI_CLUSTER=1 every replica polling this store receives the same
    // due timer and every one of them resumes the execution — fencing keeps the
    // log correct, but each loser still pays for its effects (an LLM call, a
    // fan-out of MCP invokes) up to the point it loses. With a lease store a
    // replica CLAIMS the execution first and the others skip without completing
    // the timer, so a wake is never lost if the claimant dies in between.
    //
    // On a single node this costs two indexed statements per fire (the tool-watch
    // cron: once a minute) and changes nothing else. It also turns an orphan into
    // EVIDENCE: `pnpm loom:recover` can re-drive executions whose lease expired
    // without anyone having to guess a staleness rule.
    //
    // The 60 s default TTL is the tolerance for a replica that DIED, not a bound
    // on a run — the claim is renewed every 20 s for as long as the wake takes.
    // Renewal rides this process's event loop, which is one more reason reshape
    // scripts evaluate on the sandbox worker pool rather than on it.
    leases: { store: new PostgresLeaseStore(loomDb), owner: INSTANCE_ID },
    // `fenced` stays OFF, deliberately. It would attach a K9.4 token to every
    // timer-driven resume — and a store that has seen a token REJECTS any later
    // append without one. Every other writer here is unfenced: the HTTP gate
    // responses (dashboards.ts, governance.ts), every `runtime.start` in the
    // services, and the child supervisor, which has no fence option at all. So
    // flipping this alone would turn the first timed wake on an execution into a
    // guarantee that its next human response is refused. "Fenced everywhere" is
    // the precondition loom's own option text states; it is a cross-cutting
    // change, and the leases above already remove the duplicate wake it would
    // have made safe. `cancel()` fences on its own regardless (orphans.ts).
  },
  execution: {
    effectMiddleware: middleware,
    // R9 — per-execution token budget + spawn limits (envelope.ts holds the sizing and why). The
    // LLM rate limit is NOT `envelope.rateLimit` (that meters every effect, and hydration fans out
    // an mcp.invoke per widget); it is a model-only bucket in `middleware`.
    envelope: envelopeConfig(ENVELOPE),
    registerEffects: (fx) => {
      effectRuntime = fx; // captured for the transient (non-durable) read path
      bindPlannerRuntime(fx); // the planner's transient model/tool calls run on the same runtime
      // toolsTtlMs 0: re-list per invoke batch so backend deploys are observed
      // immediately (single-flight dedupes the refresh inside a fan-out).
      // `resultFidelity` stays at its "value" default, deliberately. The half of
      // ADR 0072 D3 worth having — MCP_UI_OBSERVED, which records a dispatch's
      // ui:// resource URI + content hash + pin state — is emitted UNCONDITIONALLY:
      // loom reads the full CallToolResult either way and fidelity decides only
      // what is handed BACK. So "full" would buy nothing here and cost a lot: the
      // mcp.invoke output shape is a durable step contract that every hydrate
      // consumer reads, and hydration RENDERS data rather than prompting with it.
      // Revisit if genUI ever consumes a third-party UI-bearing MCP server.
      registerMcpInvoke(mcpClient, fx, { server: "genui-domain", toolsTtlMs: 0 });
      // Assert explicit resource limits rather than relying on plugin defaults —
      // an LLM-authored reshape script is untrusted input. QuickJS already
      // isolates host globals; these bound memory, CPU (interrupt ticks),
      // wall-clock, and emitted output so a runaway/memory-bomb script can't wedge
      // a hydration or bloat the event log. See SANDBOX_LIMITS for the reasoning.
      // `workers` (loom ADR 0089) evaluates on threads instead of the event
      // loop, and gives the pool a hard kill for a script the interrupt handler
      // never reaches. See SANDBOX_WORKERS for the measurements and the
      // GENUI_SANDBOX_WORKERS=0 escape hatch. main.ts warms it at boot and
      // closes it on shutdown — the pool holds live threads.
      sandbox = registerSandboxEval(fx, scripts, {
        limits: SANDBOX_LIMITS,
        workers: { count: SANDBOX_WORKERS },
      });
      registerLlmEffects(fx, llm);
      // ReAct agents (run-workflow "agent" steps). ADR 0087 — the loop runs in
      // run-workflow's RUNNER body, so what registers here is the seam it reaches:
      // the model call plus one effect per agent tool. `agentLlm` is the
      // agent-tuned Gemini (capped thinking budget + tighter deadline).
      //
      // Both were previously invisible to the runtime — the old `agent.run` effect
      // built a private EffectRuntime per request, so the model call and every tool
      // call ran outside K2, metering and retry. They are now inside all three.
      registerAgentLoopEffects(fx, agentLlm, {
        stream: process.env.GENUI_LLM_STREAM === "1",
      });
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
//
// `app.supervise` registers it with the log lifecycle (ADR 0118 D3): retention then leaves a finished
// child its parent is still parked on until that parent is answered or terminal.
childSupervisor = app.supervise(
  superviseChildren({
    runtime: app.runtime,
    flows: capabilityChildFlows(),
    // R9 — a child past these limits is never started and the parent's step fails with a
    // SpawnLimitExceededError, instead of the supervisor happily starting it.
    limits: app.envelope?.spawn,
    // K12.4 — mint the child's delegated grant at start time, bound to its own
    // execution id. The signed token is never written to the log (an append-only,
    // archived log is the wrong place for a bearer credential); the log records the
    // conferred subset and the mint is re-derived on recovery.
    delegation: { secret: DELEGATION_SECRET },
    onError: (err) => console.error(`[genui] child supervision: ${String(err).slice(0, 200)}`),
  })
);

/** The registered child supervisor: the object `app.lifecycle`'s parked-child pin consults (a test seam). */
export function registeredChildSupervisor(): ChildSupervisor {
  if (childSupervisor === undefined) throw new Error("the child supervisor is not wired yet");
  return childSupervisor;
}
