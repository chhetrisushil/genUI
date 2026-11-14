import { unwrapTainted } from "@loomwork/classify";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loomwork/llm";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { describe, expect, it } from "vitest";
import { registerAgentLoopEffects } from "../../agents/loop";
import type { RunWorkflowOutput } from "./flow";
import { RunWorkflowFlow } from "./flow";

// Deterministic ReAct verification: a stub provider emits one tool_use then
// end_turn, and a fake tool runtime answers the tool. This drives run-workflow's
// `agent` step end-to-end (dispatch → agent.run effect → AgentRunner loop → tool
// adapter → toolCallLog) without needing a live model or MCP.

const SUMMARY_RESULT = { gross_cents: 12_345_600, orders: 789, aov_cents: 15_647 };

class StubToolProvider implements LlmProvider {
  calls = 0;
  async complete(_req: LlmRequest): Promise<LlmResponse> {
    this.calls++;
    if (this.calls === 1) {
      return {
        content: "",
        stopReason: "tool_use",
        toolCalls: [{ id: "t1", name: "sales.summary", input: { from: "$now-30d", to: "$now" } }],
      };
    }
    return { content: "Gross revenue was $123,456 over the last 30 days.", stopReason: "end_turn" };
  }
}

function build(
  provider: LlmProvider = new StubToolProvider(),
  onTool?: () => void,
  eventStore: InMemoryAsyncEventStore = new InMemoryAsyncEventStore(),
  onToolArgs?: (toolId: string, args: Record<string, unknown>) => void
): WorkflowRuntime {
  const holder: { supervisor?: ChildSupervisor } = {};
  const fx = new EffectRuntime();
  // ADR 0087 — the loop runs in run-workflow's runner, so what registers here is
  // the model seam plus one effect per agent tool. `toolCall` stands in for MCP.
  registerAgentLoopEffects(fx, provider, {
    toolCall: async (toolId, args) => {
      onTool?.();
      onToolArgs?.(toolId, args);
      return SUMMARY_RESULT;
    },
  });
  const runtime = new WorkflowRuntime({
    eventStore,
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: fx,
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  runtime.registerFlow(RunWorkflowFlow.definition, RunWorkflowFlow.runner);
  holder.supervisor = superviseChildren({ runtime, flows: {} as Record<string, RegisteredFlow> });
  return runtime;
}

/** Poll to a terminal state, returning the flow output. */
async function settle(runtime: WorkflowRuntime, executionId: string): Promise<RunWorkflowOutput> {
  for (let i = 0; i < 400; i++) {
    const st = await runtime.loadState(executionId);
    if (st?.status === "completed" || st?.status === "failed" || st?.status === "cancelled") {
      return st.variables._output as RunWorkflowOutput;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("run-workflow did not reach a terminal state");
}

async function run(
  spec: unknown,
  context: Record<string, unknown>,
  runtime: WorkflowRuntime = build()
): Promise<RunWorkflowOutput> {
  const executionId = `wf-${Math.random().toString(36).slice(2)}`;
  await runtime.start(
    RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    { spec, context },
    // K12.1 — agent tool effects read the viewer from here and refuse without it.
    { executionId, principal: { actor: String(context.userId ?? "u") } }
  );
  for (let i = 0; i < 400; i++) {
    const s = await runtime.loadState(executionId);
    if (s?.status === "completed" || s?.status === "failed" || s?.status === "cancelled") {
      return s.variables._output as RunWorkflowOutput;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("run-workflow did not reach a terminal state");
}

describe("run-workflow — agent step (ReAct leaf)", () => {
  it("runs a bounded ReAct loop: calls a tool, records it, and answers", async () => {
    const out = await run(
      {
        goal: "analyze revenue",
        steps: [
          {
            id: "a",
            kind: "agent",
            ref: "data-analyst",
            inputs: { prompt: "What was gross revenue in the last 30 days?" },
          },
        ],
      },
      { userId: "u_alice" }
    );

    expect(out.ok).toBe(true);
    expect(out.steps[0].kind).toBe("agent");
    const output = out.steps[0].output as {
      content: string;
      iterations: number;
      toolCallLog: { toolName: string; toolOutput: unknown }[];
    };
    expect(output.iterations).toBe(2); // tool_use turn + end_turn turn
    expect(output.toolCallLog).toHaveLength(1);
    expect(output.toolCallLog[0].toolName).toBe("sales.summary");
    // Tainted at ingress (ADR 0085) — the log records the envelope, which is the
    // point: a replay hands back a value that is still marked untrusted.
    expect(unwrapTainted(output.toolCallLog[0].toolOutput)).toEqual(SUMMARY_RESULT);
    expect(output.content).toMatch(/revenue/i);
  });

  it("fails cleanly (ok=false) for an unknown agent", async () => {
    const out = await run(
      { goal: "x", steps: [{ id: "a", kind: "agent", ref: "nope", inputs: { prompt: "hi" } }] },
      { userId: "u" }
    );
    expect(out.ok).toBe(false);
    expect(out.steps[0].error).toMatch(/unknown agent/);
  });

  it("fails cleanly when an agent step has no prompt", async () => {
    const out = await run(
      { goal: "x", steps: [{ id: "a", kind: "agent", ref: "data-analyst", inputs: {} }] },
      { userId: "u" }
    );
    expect(out.ok).toBe(false);
    expect(out.steps[0].error).toMatch(/requires an inputs.prompt/);
  });

  it("journals ONE frame per turn and per tool call, not one for the whole loop", async () => {
    // The reason ADR 0087 exists, asserted where genUI can actually observe it.
    // Under the old `agent.run` effect the entire loop was a SINGLE step frame, so
    // a crash anywhere re-ran every model call and every tool call from the top.
    // `agentLoop$` issues ctx.execute per turn with ids minted #turn:<i> and
    // #turn:<i>:tool:<j>, both pure functions of logged inputs — which is what lets
    // the kernel serve a completed turn from the log on a re-drive instead of
    // re-invoking it. (That serving is loom's own behaviour, crash-injected in its
    // agentLoopCrash suite; what is genUI's to prove is the granularity.)
    const eventStore = new InMemoryAsyncEventStore();
    const runtime = build(new StubToolProvider(), undefined, eventStore);
    const executionId = `wf-frames-${Math.random().toString(36).slice(2)}`;
    await runtime.start(
      RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
      {
        spec: {
          goal: "analyze revenue",
          steps: [{ id: "a", kind: "agent", ref: "data-analyst", inputs: { prompt: "revenue?" } }],
        },
        context: { userId: "u_alice" },
      },
      { executionId, principal: { actor: "u_alice" } }
    );
    const out = await settle(runtime, executionId);
    expect(out.ok).toBe(true);

    const events = await eventStore.read(executionId);
    const stepIds = events
      .filter((e) => e.eventType === "STEP_COMPLETED")
      .map((e) => (e.payload as { stepId?: string }).stepId ?? "");

    // Two model turns (tool_use, then end_turn) and the one tool call between them.
    expect(stepIds).toContain("data-analyst#turn:0");
    expect(stepIds).toContain("data-analyst#turn:0:tool:0");
    expect(stepIds).toContain("data-analyst#turn:1");
    // And emphatically NOT a single opaque frame for the whole loop.
    expect(stepIds).not.toContain("agent.run");
    expect(stepIds.filter((id) => id.startsWith("data-analyst#turn:")).length).toBeGreaterThan(2);
  });

  it("scopes tool calls to the viewer even when the agent runs AFTER a gate resume", async () => {
    // The defect this pins, found by running it live rather than by any test
    // here: loom carries the K12.1 principal in RunOptions, PER CALL, and does
    // not persist it — so an execution that parks on a gate and is resumed
    // arrives with none. Every genUI agent turn is preceded by a clarification
    // gate, so that is the normal path. The tool call failed closed
    // ("ran with no principal") after the model had already chosen its tool.
    //
    // Every earlier test started the flow directly with a principal and never
    // resumed through a gate first, which is exactly why they all passed.
    const seen: Record<string, unknown>[] = [];
    const runtime = build(new StubToolProvider(), undefined, undefined, (_id, args) => {
      seen.push(args);
    });
    const executionId = `wf-gate-${Math.random().toString(36).slice(2)}`;
    await runtime.start(
      RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
      {
        spec: {
          goal: "analyze after a gate",
          steps: [
            { id: "clarify", kind: "gate", inputs: {} },
            { id: "a", kind: "agent", ref: "data-analyst", inputs: { prompt: "revenue?" } },
          ],
        },
        context: { userId: "u_alice" },
      },
      // NOTE: no principal, deliberately — the resume below cannot carry one
      // either, which is the whole point.
      { executionId }
    );
    // Wait for the gate to park before answering it.
    for (let i = 0; i < 400; i++) {
      if ((await runtime.loadState(executionId))?.status === "suspended") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    await runtime.resume(executionId, { eventType: "gate", payload: { ok: true } });
    const out = await settle(runtime, executionId);

    expect(out.ok, `agent step failed: ${JSON.stringify(out.steps.map((s) => s.error))}`).toBe(
      true
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].__user).toBe("u_alice");
  });

  it("the principal recorded at start survives a gate resume on its own (loom ADR 0111)", async () => {
    // loom now records the principal on EXECUTION_STARTED and rehydrates it on
    // resume. This run carries NO context.userId, so the viewerByExecution bridge
    // in agents/loop.ts has nothing to register: __user can only come from the
    // persisted principal. When no pre-252cf914 run can still be parked, the bridge
    // can go and this test is what proves that is safe.
    const seen: Record<string, unknown>[] = [];
    const runtime = build(new StubToolProvider(), undefined, undefined, (_id, args) => {
      seen.push(args);
    });
    const executionId = `wf-principal-${Math.random().toString(36).slice(2)}`;
    await runtime.start(
      RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
      {
        spec: {
          goal: "analyze after a gate",
          steps: [
            { id: "clarify", kind: "gate", inputs: {} },
            { id: "a", kind: "agent", ref: "data-analyst", inputs: { prompt: "revenue?" } },
          ],
        },
        context: {},
      },
      { executionId, principal: { actor: "u_bob" } }
    );
    for (let i = 0; i < 400; i++) {
      if ((await runtime.loadState(executionId))?.status === "suspended") break;
      await new Promise((r) => setTimeout(r, 5));
    }
    // The resume carries no principal: what scopes the tool call is what the log holds.
    await runtime.resume(executionId, { eventType: "gate", payload: { ok: true } });
    const out = await settle(runtime, executionId);

    expect(out.ok, `agent step failed: ${JSON.stringify(out.steps.map((s) => s.error))}`).toBe(
      true
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].__user).toBe("u_bob");
  });
});
