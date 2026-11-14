import { EffectRuntime, ToolEffect } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";

// ── Shared in-memory loom harness (flow integration tests) ───────────────────
// Extracts the pattern from flows/run-workflow/*.test.ts: a real WorkflowRuntime
// backed by in-memory event/snapshot stores + a configurable EffectRuntime + the
// child supervisor. Register the flow(s) under test and their effects (offline
// LLM, fake mcp.invoke, real sandbox), start, and poll to a terminal state — a
// capability/agent step suspends the parent and the supervisor resumes it out of
// band, so the start() handle never observes completion. No DB, no live model.

export interface HarnessOptions {
  /** Flows to register (the flow under test + any child flows it starts). */
  flows?: RegisteredFlow[];
  /** capability flowId → child flow, for the supervisor to resume awaitChild. */
  childFlows?: Record<string, RegisteredFlow>;
  /** Register test-double effects on the runtime's EffectRuntime (LLM/mcp/sandbox). */
  registerEffects?: (fx: EffectRuntime) => void;
}

export interface Harness {
  runtime: WorkflowRuntime;
  fx: EffectRuntime;
  eventStore: InMemoryAsyncEventStore;
}

export function buildHarness(opts: HarnessOptions = {}): Harness {
  const holder: { supervisor?: ChildSupervisor } = {};
  const fx = new EffectRuntime();
  opts.registerEffects?.(fx);
  const eventStore = new InMemoryAsyncEventStore();
  const runtime = new WorkflowRuntime({
    eventStore,
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: fx,
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  for (const f of opts.flows ?? []) runtime.registerFlow(f.definition, f.runner);
  holder.supervisor = superviseChildren({ runtime, flows: opts.childFlows ?? {} });
  return { runtime, fx, eventStore };
}

/** Register a fake `mcp.invoke` effect returning canned raw output keyed by tool
 * name — bypasses the schema-hash pin (that path is covered separately), so a
 * flow's tool fetches resolve deterministically. Throws for an unmapped tool. */
export function fakeMcpInvoke(rawByTool: Record<string, unknown>): (fx: EffectRuntime) => void {
  return (fx) => {
    fx.register(
      "mcp.invoke",
      new ToolEffect(async (input: unknown) => {
        const { toolName } = input as { toolName: string };
        if (!(toolName in rawByTool)) throw new Error(`no fake mcp output for "${toolName}"`);
        return rawByTool[toolName];
      })
    );
  };
}

/** Poll an execution to a terminal state (mirrors loom's own orchestration tests). */
export async function pollToTerminal(
  runtime: WorkflowRuntime,
  executionId: string,
  timeoutMs = 4000
): Promise<{ status: string; variables: Record<string, unknown> }> {
  const deadline = timeoutMs / 5;
  for (let i = 0; i < deadline; i++) {
    const s = await runtime.loadState(executionId);
    if (s?.status === "completed" || s?.status === "failed" || s?.status === "cancelled") {
      return s as { status: string; variables: Record<string, unknown> };
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`execution ${executionId} did not reach a terminal state in ${timeoutMs}ms`);
}

let seq = 0;

/** Start a flow and return its output once terminal. `executionId` is a stable
 * per-call counter (deterministic — no Math.random, which is banned in scripts and
 * would make replay non-reproducible). */
export async function runFlow<TOut>(
  harness: Harness,
  flow: RegisteredFlow,
  input: unknown,
  executionId = `wf-test-${seq++}`
): Promise<{ output: TOut; state: { status: string; variables: Record<string, unknown> } }> {
  await harness.runtime.start(flow as unknown as Parameters<WorkflowRuntime["start"]>[0], input, {
    executionId,
  });
  const state = await pollToTerminal(harness.runtime, executionId);
  return { output: state.variables._output as TOut, state };
}
