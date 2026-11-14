import { capability$ } from "@loomwork/capability";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type FlowRunner, type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { catalog } from "../../capabilities/registry";
import { GATE_SIGNAL } from "../../human/effects";
import { RunWorkflowFlow } from "./flow";

// Verifies human-in-the-loop gates end-to-end against loom's real durable
// suspend/resume: a gate step parks the workflow, a resume delivers the response
// (which becomes the gate's output), and downstream steps read it via templating.
// An echo capability lets us assert the response flowed across steps.

const echoRunner: FlowRunner<Record<string, unknown>, Record<string, unknown>> = async (_c, i) => i;
const echoFlow = {
  definition: {
    _tag: "FlowDefinition",
    id: "echo-child",
    name: "echo",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [],
  },
  runner: echoRunner,
} as unknown as RegisteredFlow;

beforeAll(() => {
  catalog.register(
    capability$({
      id: "echo-cap",
      name: "echo",
      intent: "echo",
      inputSchema: z.object({}).passthrough(),
      flow: echoFlow,
    })
  );
});

function build(): WorkflowRuntime {
  const holder: { supervisor?: ChildSupervisor } = {};
  const runtime = new WorkflowRuntime({
    eventStore: new InMemoryAsyncEventStore(),
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: new EffectRuntime(),
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  runtime.registerFlow(RunWorkflowFlow.definition, RunWorkflowFlow.runner);
  runtime.registerFlow(echoFlow.definition, echoFlow.runner);
  holder.supervisor = superviseChildren({ runtime, flows: { "echo-child": echoFlow } });
  return runtime;
}

interface Settled {
  status: "completed" | "gate";
  output?: { ok: boolean; steps: { id: string; output?: unknown }[] };
  correlationKey?: string;
}

async function settle(runtime: WorkflowRuntime, executionId: string): Promise<Settled> {
  for (let i = 0; i < 400; i++) {
    const s = await runtime.loadState(executionId);
    if (s) {
      if (s.status === "completed" || s.status === "failed" || s.status === "cancelled") {
        return { status: "completed", output: s.variables._output as Settled["output"] };
      }
      if (s.status === "suspended" && s.suspendedOn?.on === GATE_SIGNAL) {
        return { status: "gate", correlationKey: s.suspendedOn.correlationKey };
      }
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("did not settle");
}

async function start(
  runtime: WorkflowRuntime,
  spec: unknown,
  ctx: Record<string, unknown>,
  id: string
) {
  await runtime.start(
    RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    { spec, context: ctx },
    { executionId: id }
  );
  return settle(runtime, id);
}

describe("run-workflow — human gate (durable suspend/resume)", () => {
  it("parks on a gate, then resumes with the response as the gate's output", async () => {
    const runtime = build();
    const spec = {
      goal: "g",
      steps: [{ id: "g", kind: "gate", inputs: { question: "Proceed?", kind: "approval" } }],
    };
    const parked = await start(runtime, spec, { userId: "u" }, "wf-g1");
    expect(parked.status).toBe("gate");
    expect(parked.correlationKey).toBe("g");

    await runtime.resume("wf-g1", {
      eventType: GATE_SIGNAL,
      payload: { approved: true, note: "ok" },
    });
    const done = await settle(runtime, "wf-g1");
    expect(done.status).toBe("completed");
    expect(done.output?.ok).toBe(true);
    expect(done.output?.steps[0].output).toEqual({ approved: true, note: "ok" });
  });

  it("flows the gate response into a downstream step via templating", async () => {
    const runtime = build();
    const spec = {
      goal: "g",
      steps: [
        { id: "g", kind: "gate", inputs: { question: "Proceed?", kind: "approval" } },
        {
          id: "e",
          kind: "capability",
          ref: "echo-cap",
          inputs: { approved: "{{steps.g.output.approved}}", note: "downstream" },
          dependsOn: ["g"],
        },
      ],
    };
    const parked = await start(runtime, spec, { userId: "u" }, "wf-g2");
    expect(parked.status).toBe("gate");

    await runtime.resume("wf-g2", { eventType: GATE_SIGNAL, payload: { approved: true } });
    const done = await settle(runtime, "wf-g2");
    expect(done.status).toBe("completed");
    const echoed = done.output?.steps.find((s) => s.id === "e");
    expect(echoed?.output).toEqual({ userId: "u", approved: true, note: "downstream" });
  });
});
