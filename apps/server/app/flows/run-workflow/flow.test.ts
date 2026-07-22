import { capability$ } from "@loom/capability";
import { EffectRuntime } from "@loom/effect-runtime";
import { InMemoryAsyncEventStore } from "@loom/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loom/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loom/snapshot-runtime";
import { type FlowRunner, type RegisteredFlow, WorkflowRuntime } from "@loom/workflow-runtime";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { catalog } from "../../capabilities/registry";
import type { RunWorkflowOutput } from "./flow";
import { RunWorkflowFlow } from "./flow";

// Integration test: drive run-workflow against loom's REAL in-memory
// orchestration so topoWaves + resolveStepInputs + capabilityFlowId dispatch +
// awaitChild (spawn → suspend → supervisor resume) are all exercised end-to-end.
// A trivial "echo" capability (its flow returns its input) lets us assert both
// the context/input merge and cross-step dependency templating.

const echoRunner: FlowRunner<Record<string, unknown>, Record<string, unknown>> = async (
  _ctx,
  input
) => input;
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
  // Register a test capability into the module-singleton catalog (vitest isolates
  // modules per test file, so this doesn't leak into registry.test.ts).
  catalog.register(
    capability$({
      id: "echo-cap",
      name: "echo",
      intent: "echo the input back",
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

async function run(spec: unknown, context: Record<string, unknown>): Promise<RunWorkflowOutput> {
  const runtime = build();
  const executionId = `wf-${Math.random().toString(36).slice(2)}`;
  await runtime.start(
    RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    { spec, context },
    { executionId }
  );
  // A capability step suspends the parent and the supervisor resumes it out of
  // band, so the start() handle never observes the post-resume completion. Poll
  // to a terminal state (loom's own orchestration test does the same).
  for (let i = 0; i < 400; i++) {
    const s = await runtime.loadState(executionId);
    if (s?.status === "completed" || s?.status === "failed" || s?.status === "cancelled") {
      return s.variables._output as RunWorkflowOutput;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("run-workflow did not reach a terminal state");
}

describe("run-workflow — capability step via awaitChild", () => {
  it("spawns the capability's child flow and merges context + inputs", async () => {
    const out = await run(
      {
        goal: "g",
        steps: [{ id: "a", kind: "capability", ref: "echo-cap", inputs: { msg: "hi" } }],
      },
      { userId: "u" }
    );
    expect(out.ok).toBe(true);
    expect(out.steps).toHaveLength(1);
    expect(out.steps[0].status).toBe("SUCCESS");
    expect(out.steps[0].output).toEqual({ userId: "u", msg: "hi" });
  });

  it("resolves a cross-step dependency template and orders dependents after deps", async () => {
    const out = await run(
      {
        goal: "g",
        steps: [
          { id: "a", kind: "capability", ref: "echo-cap", inputs: { msg: "hi" } },
          {
            id: "b",
            kind: "capability",
            ref: "echo-cap",
            inputs: { prev: "{{steps.a.output.msg}}" },
            dependsOn: ["a"],
          },
        ],
      },
      { userId: "u" }
    );
    expect(out.ok).toBe(true);
    const b = out.steps.find((s) => s.id === "b");
    expect(b?.output).toEqual({ userId: "u", prev: "hi" });
  });

  it("fails a step (ok=false) when the capability is unknown", async () => {
    const out = await run(
      { goal: "g", steps: [{ id: "a", kind: "capability", ref: "missing-cap", inputs: {} }] },
      { userId: "u" }
    );
    expect(out.ok).toBe(false);
    expect(out.steps[0].status).toBe("ERROR");
    expect(out.steps[0].error).toMatch(/unknown capability/);
  });
});
