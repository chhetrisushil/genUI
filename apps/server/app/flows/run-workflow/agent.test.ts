import { EffectRuntime, ToolEffect } from "@loom/effect-runtime";
import { InMemoryAsyncEventStore } from "@loom/event-runtime";
import type { LlmProvider, LlmRequest, LlmResponse } from "@loom/llm";
import { type ChildSupervisor, superviseChildren } from "@loom/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loom/snapshot-runtime";
import { type RegisteredFlow, WorkflowRuntime } from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { registerAgentRunEffect } from "../../agents/execute";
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

function build(): WorkflowRuntime {
  const holder: { supervisor?: ChildSupervisor } = {};
  const fx = new EffectRuntime();
  // Register the agent.run effect with a stub provider + fake tools (no MCP).
  registerAgentRunEffect(fx, new StubToolProvider(), {
    buildToolRuntime: () => {
      const toolFx = new EffectRuntime();
      toolFx.register("sales.summary", new ToolEffect(async () => SUMMARY_RESULT));
      return toolFx;
    },
    maxIterations: 5,
  });
  const runtime = new WorkflowRuntime({
    eventStore: new InMemoryAsyncEventStore(),
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: fx,
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  runtime.registerFlow(RunWorkflowFlow.definition, RunWorkflowFlow.runner);
  holder.supervisor = superviseChildren({ runtime, flows: {} as Record<string, RegisteredFlow> });
  return runtime;
}

async function run(spec: unknown, context: Record<string, unknown>): Promise<RunWorkflowOutput> {
  const runtime = build();
  const executionId = `wf-${Math.random().toString(36).slice(2)}`;
  await runtime.start(
    RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    { spec, context },
    { executionId }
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
    expect(output.toolCallLog[0].toolOutput).toEqual(SUMMARY_RESULT);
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
});
