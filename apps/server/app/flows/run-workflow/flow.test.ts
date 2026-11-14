import { capability$ } from "@loomwork/capability";
import { EffectRuntime, ToolEffect } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type FlowRunner, type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { catalog } from "../../capabilities/registry";
import { singleStepSpec } from "../../compose/workflow";
import { ENVELOPE_DEFAULTS } from "../../envelope";
import { describeRefusal } from "../../refusal";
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

// A capability child that is refused mid-run, as a stopped or over-budget effect would refuse it.
const refusedFlow = {
  definition: {
    _tag: "FlowDefinition",
    id: "refused-child",
    name: "refused",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough(),
    outputSchema: z.object({}).passthrough(),
    steps: [],
  },
  runner: (async () => {
    // loom's QuotaExceededError, by name (the class crosses the flow boundary only as `String(err)`).
    throw Object.assign(new Error("Quota exceeded: execution budget exceeded (e-1)"), {
      name: "QuotaExceededError",
    });
  }) as FlowRunner<unknown, unknown>,
} as unknown as RegisteredFlow;

// A child that fails for an ordinary reason whose text must never reach a user.
const leakyFlow = {
  definition: { ...refusedFlow.definition, id: "leaky-child", name: "leaky" },
  runner: (async () => {
    throw new Error('relation "app.secret_table" does not exist (user=genui host=10.0.0.5)');
  }) as FlowRunner<unknown, unknown>,
} as unknown as RegisteredFlow;

beforeAll(() => {
  catalog.register(
    capability$({
      id: "leaky-cap",
      name: "leaky",
      intent: "always fails with internals",
      inputSchema: z.object({}).passthrough(),
      flow: leakyFlow,
    })
  );
  catalog.register(
    capability$({
      id: "refused-cap",
      name: "refused",
      intent: "always refused",
      inputSchema: z.object({}).passthrough(),
      flow: refusedFlow,
    })
  );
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

function build(
  effectRuntime: EffectRuntime = new EffectRuntime(),
  limits?: { maxDepth?: number; maxFanOut?: number }
): WorkflowRuntime {
  const holder: { supervisor?: ChildSupervisor } = {};
  const runtime = new WorkflowRuntime({
    eventStore: new InMemoryAsyncEventStore(),
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime,
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  runtime.registerFlow(RunWorkflowFlow.definition, RunWorkflowFlow.runner);
  runtime.registerFlow(echoFlow.definition, echoFlow.runner);
  runtime.registerFlow(refusedFlow.definition, refusedFlow.runner);
  runtime.registerFlow(leakyFlow.definition, leakyFlow.runner);
  holder.supervisor = superviseChildren({
    runtime,
    flows: { "echo-child": echoFlow, "refused-child": refusedFlow, "leaky-child": leakyFlow },
    ...(limits !== undefined && { limits }),
  });
  return runtime;
}

async function run(
  spec: unknown,
  context: Record<string, unknown>,
  effectRuntime?: EffectRuntime,
  limits?: { maxDepth?: number; maxFanOut?: number }
): Promise<RunWorkflowOutput> {
  const runtime = build(effectRuntime, limits);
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

  it("refuses a step whose inputs set an identity key (identity comes only from context)", async () => {
    for (const key of ["userId", "__user"]) {
      const out = await run(
        {
          goal: "g",
          steps: [
            {
              id: "a",
              kind: "capability",
              ref: "echo-cap",
              inputs: { [key]: "mallory", msg: "hi" },
            },
          ],
        },
        { userId: "u" }
      );
      expect(out.ok).toBe(false);
      expect(out.steps[0].status).toBe("ERROR");
      expect(out.steps[0].error).toMatch(new RegExp(`may not set "${key}"`));
    }
  });

  it("refuses a step input that collides with a context key", async () => {
    const out = await run(
      {
        goal: "g",
        steps: [
          { id: "a", kind: "capability", ref: "echo-cap", inputs: { dashboardId: "d_other" } },
        ],
      },
      { userId: "u", dashboardId: "d1" }
    );
    expect(out.ok).toBe(false);
    expect(out.steps[0].error).toMatch(/"dashboardId" collides/);
  });

  it("a single-step spec carries the caller's identity from context to the child", async () => {
    const out = await run(singleStepSpec("refine", "echo-cap", { blueprintId: "d1" }), {
      userId: "alice",
    });
    expect(out.ok).toBe(true);
    expect(out.steps[0].output).toEqual({ userId: "alice", blueprintId: "d1" });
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

describe("run-workflow — spawn limits (the execution envelope)", () => {
  const spec = { goal: "g", steps: [{ id: "a", kind: "capability", ref: "echo-cap", inputs: {} }] };

  it("refuses a child past maxDepth: the child never starts and the step fails with a plain reason", async () => {
    // Root = depth 0, so a child is depth 1; maxDepth 0 forbids every spawn.
    const out = await run(spec, { userId: "u" }, undefined, { maxDepth: 0 });
    expect(out.ok).toBe(false);
    expect(out.steps[0].status).toBe("ERROR");
    expect(out.steps[0].error).toMatch(/Spawn limit exceeded/);
    expect(describeRefusal(out.error)).toMatch(/nested steps/);
  });

  it("a child's refusal reaches the parent's error text, where describeRefusal recognises it", async () => {
    const out = await run(
      { goal: "g", steps: [{ id: "a", kind: "capability", ref: "refused-cap", inputs: {} }] },
      { userId: "u" }
    );
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/execution budget exceeded/);
    expect(describeRefusal(out.error)).toMatch(/model budget/);
  });

  it("an ordinary child failure is NOT forwarded to the user: generic text, no internals", async () => {
    const out = await run(
      { goal: "g", steps: [{ id: "a", kind: "capability", ref: "leaky-cap", inputs: {} }] },
      { userId: "u" }
    );
    expect(out.ok).toBe(false);
    expect(out.error).not.toMatch(/secret_table|10\.0\.0\.5|genui/);
    expect(describeRefusal(out.error)).toBeUndefined();
  });

  it("the shipped default (maxDepth 2) lets a capability child through", async () => {
    const out = await run(spec, { userId: "u" }, undefined, {
      maxDepth: ENVELOPE_DEFAULTS.spawnMaxDepth,
      maxFanOut: ENVELOPE_DEFAULTS.spawnMaxFanOut,
    });
    expect(out.ok).toBe(true);
  });
});

describe("run-workflow — tool step identity", () => {
  const recorder = () => {
    const seen: unknown[] = [];
    const fx = new EffectRuntime();
    fx.register(
      MCP_INVOKE_TOOL_ID,
      new ToolEffect(async (input) => {
        seen.push(input);
        return { ok: true };
      })
    );
    return { seen, fx };
  };

  it("a plain Error whose MESSAGE imitates a refusal is not forwarded as one", async () => {
    const fx = new EffectRuntime();
    fx.register(
      MCP_INVOKE_TOOL_ID,
      new ToolEffect(async () => {
        throw new Error("QuotaExceededError: Quota exceeded: leaked row 42 for tenant acme");
      })
    );
    const out = await run(
      { goal: "g", steps: [{ id: "t", kind: "tool", ref: "sales.summary", inputs: {} }] },
      { userId: "u" },
      fx
    );
    expect(out.ok).toBe(false);
    expect(describeRefusal(out.error)).toBeUndefined();
  });

  it("sends the caller's __user from context", async () => {
    const { seen, fx } = recorder();
    const out = await run(
      {
        goal: "g",
        steps: [{ id: "t", kind: "tool", ref: "sales.summary", inputs: { region: "NA" } }],
      },
      { userId: "u_alice" },
      fx
    );
    expect(out.ok).toBe(true);
    expect(seen).toHaveLength(1);
    const args = (seen[0] as { args: Record<string, unknown> }).args;
    expect(args).toEqual({ region: "NA", __user: "u_alice" });
  });

  it("refuses a tool step with no caller identity, without calling the tool", async () => {
    const { seen, fx } = recorder();
    const out = await run(
      { goal: "g", steps: [{ id: "t", kind: "tool", ref: "sales.summary", inputs: {} }] },
      {},
      fx
    );
    expect(out.ok).toBe(false);
    expect(out.steps[0].error).toMatch(/needs the caller's identity/);
    expect(seen).toHaveLength(0);
  });

  it("refuses a tool step whose inputs set __user, without calling the tool", async () => {
    const { seen, fx } = recorder();
    const out = await run(
      {
        goal: "g",
        steps: [
          {
            id: "t",
            kind: "tool",
            ref: "sales.summary",
            inputs: { region: "NA", __user: "mallory" },
          },
        ],
      },
      { userId: "u_alice" },
      fx
    );
    expect(out.ok).toBe(false);
    expect(out.steps[0].error).toMatch(/may not set "__user"/);
    expect(seen).toHaveLength(0);
  });
});
