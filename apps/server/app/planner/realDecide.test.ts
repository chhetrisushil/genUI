import {
  type EffectContext,
  EffectRuntime,
  ToolEffect,
  signDelegation,
} from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { MCP_INVOKE_TOOL_ID } from "@loomwork/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loomwork/plugin-sandbox";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import type { TransientInvoker } from "@loomwork/ui-hydration";
import type { DecideScope } from "@loomwork/ui-planner";
import { type RegisteredFlow, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { afterEach, describe, expect, it } from "vitest";
import { pollToTerminal } from "../../test/loomHarness";
import { DELEGATION_SECRET, capabilityAuthorizer } from "../capabilities/authz";
import { GenerateDashboardFlow } from "../flows/generate-dashboard/flow";
import { LLM_GENERATE } from "../llm/effects";
import { bindPlannerRuntime, planner } from "./instance";

// The production wiring end to end through loom's REAL `WorkflowContext.decide` (not a stand-in
// scope): a real WorkflowRuntime, genUI's production `capabilityAuthorizer()`, and the invoker
// the production `planner()` builds for a decider's scope. Proves the scope carries the deciding
// execution's identity AND its delegated principal into the authorizer.

type Seen = Pick<EffectContext, "workflowId" | "executionId" | "principal"> & { toolId: string };

function rig() {
  const seen: Seen[] = [];
  const fx = new EffectRuntime([], { authorizer: capabilityAuthorizer() });
  for (const id of [MCP_INVOKE_TOOL_ID, SANDBOX_TOOL_ID, LLM_GENERATE]) {
    fx.register(
      id,
      new ToolEffect(async (_in: unknown, c: EffectContext) => {
        seen.push({
          toolId: id,
          workflowId: c.workflowId,
          executionId: c.executionId,
          principal: c.principal,
        });
        return "ok";
      })
    );
  }
  bindPlannerRuntime(fx);
  const runtime = new WorkflowRuntime({
    eventStore: new InMemoryAsyncEventStore(),
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: fx,
    // loom R3k (ADR 0111): the kernel records a principal's delegation as a DIGEST, never the
    // token, so a start that carries one needs something that can restore it after a park or a
    // crash. Production never starts a flow with a delegation (the supervisor mints children's);
    // this rig does, so it re-mints the same narrowed grant from the actor alone, the way an app's
    // own grant table would.
    principalResolver: {
      resolve: (record) =>
        record.delegation === undefined
          ? record.identity === undefined
            ? undefined
            : { ...record.identity }
          : {
              ...record.identity,
              delegation: signDelegation(DELEGATION_SECRET, record.identity?.actor ?? "", [
                SANDBOX_TOOL_ID,
              ]),
            },
    },
  });
  // The PRODUCTION definition (id "generate-dashboard", so it holds that flow's grant row) with a
  // probe runner: no second flow$ declaration for the compiler to analyse.
  const flow: RegisteredFlow = {
    definition: GenerateDashboardFlow.definition,
    runner: (async (ctx: {
      decide: (id: string, d: (s: DecideScope) => Promise<unknown>) => Promise<unknown>;
    }) => {
      const p = planner("generate-dashboard") as unknown as {
        opts: { invoker: (s: DecideScope) => TransientInvoker };
      };
      return ctx.decide("probe", async (scope) => {
        const inv = p.opts.invoker(scope);
        const outcome = async (toolId: string) =>
          inv.invokeTransient(toolId, {}).then(
            () => "admitted",
            (e: Error) => `refused: ${e.message}`
          );
        return { sandbox: await outcome(SANDBOX_TOOL_ID), llm: await outcome(LLM_GENERATE) };
      });
    }) as never,
  };
  return { seen, runtime, flow };
}

let n = 0;
afterEach(() => {
  n += 1;
});

describe("the production planner through loom's real ctx.decide", () => {
  it("a delegated principal reaches the authorizer: sandbox.eval admitted, llm.generate refused", async () => {
    const { seen, runtime, flow } = rig();
    const executionId = `real-decide-delegated-${n}`;
    const delegation = signDelegation(DELEGATION_SECRET, "child-1", [SANDBOX_TOOL_ID]);
    await runtime.start(flow as never, {}, {
      executionId,
      principal: { actor: "child-1", delegation },
    } as never);
    const state = await pollToTerminal(runtime, executionId);
    expect(state.status).toBe("completed");
    const out = state.variables._output as { sandbox: string; llm: string };
    expect(out.sandbox).toBe("admitted");
    expect(out.llm).toMatch(/not in the delegated grant set/);
    // the admitted effect ran AS the deciding execution, with its actor
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      toolId: SANDBOX_TOOL_ID,
      workflowId: "generate-dashboard",
      executionId,
      principal: { actor: "child-1" },
    });
  });

  it("with no principal, both are admitted under the flow's own row", async () => {
    const { seen, runtime, flow } = rig();
    const executionId = `real-decide-bare-${n}`;
    await runtime.start(flow as never, {}, { executionId });
    const state = await pollToTerminal(runtime, executionId);
    expect(state.status).toBe("completed");
    expect(state.variables._output).toEqual({ sandbox: "admitted", llm: "admitted" });
    expect(seen.map((s) => [s.toolId, s.workflowId, s.executionId])).toEqual([
      [SANDBOX_TOOL_ID, "generate-dashboard", executionId],
      [LLM_GENERATE, "generate-dashboard", executionId],
    ]);
    expect(seen.every((s) => s.principal === undefined)).toBe(true);
  });
});
