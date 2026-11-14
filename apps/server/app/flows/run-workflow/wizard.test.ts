import type { FormSpec } from "@genui/shared";
import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { type ChildSupervisor, superviseChildren } from "@loomwork/orchestration";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { WorkflowRuntime } from "@loomwork/workflow-runtime";
import { describe, expect, it } from "vitest";
import { collectWizardValues, wizardSpec } from "../../compose/wizard";
import { GATE_SIGNAL } from "../../human/effects";
import { RunWorkflowFlow } from "./flow";

// Drives a whole multi-step wizard against loom's real durable suspend/resume:
// the gate chain parks on each step in turn, every resume carries that step's
// form values, and on completion each step's values survive so the caller can
// assemble them (collectWizardValues) into the report prompt.

function build(): WorkflowRuntime {
  const holder: { supervisor?: ChildSupervisor } = {};
  const runtime = new WorkflowRuntime({
    eventStore: new InMemoryAsyncEventStore(),
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: new EffectRuntime(),
    onEvent: (e) => holder.supervisor?.onEvent(e),
  });
  runtime.registerFlow(RunWorkflowFlow.definition, RunWorkflowFlow.runner);
  holder.supervisor = superviseChildren({ runtime, flows: {} });
  return runtime;
}

type Settled =
  | { status: "gate"; correlationKey?: string }
  | {
      status: "completed";
      output?: {
        ok: boolean;
        steps: { id: string; status: "SUCCESS" | "ERROR"; output?: unknown }[];
      };
    };

async function settle(runtime: WorkflowRuntime, id: string): Promise<Settled> {
  for (let i = 0; i < 400; i++) {
    const s = await runtime.loadState(id);
    if (s) {
      if (s.status === "completed" || s.status === "failed" || s.status === "cancelled") {
        return {
          status: "completed",
          output: s.variables._output as Settled extends { output?: infer O } ? O : never,
        };
      }
      if (s.status === "suspended" && s.suspendedOn?.on === GATE_SIGNAL) {
        return { status: "gate", correlationKey: s.suspendedOn.correlationKey };
      }
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("did not settle");
}

const form = (name: string): FormSpec => ({ fields: [{ name, label: name, kind: "text" }] });

describe("run-workflow — multi-step wizard (durable gate chain)", () => {
  it("parks on each step, resumes with values, and preserves every step's answers", async () => {
    const runtime = build();
    const spec = wizardSpec("Build a custom report", [
      { id: "scope", form: form("metric") },
      { id: "segment", form: form("region") },
      { id: "detail", form: form("reportTitle") },
    ]);

    await runtime.start(
      RunWorkflowFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
      { spec, context: { userId: "u" } },
      { executionId: "wiz-seq" }
    );

    // Step 1 parks.
    let at = await settle(runtime, "wiz-seq");
    expect(at.status).toBe("gate");
    expect((at as { correlationKey?: string }).correlationKey).toBe("scope");

    // Submit step 1 → parks on step 2.
    await runtime.resume("wiz-seq", { eventType: GATE_SIGNAL, payload: { metric: "Revenue" } });
    at = await settle(runtime, "wiz-seq");
    expect((at as { correlationKey?: string }).correlationKey).toBe("segment");

    // Submit step 2 → parks on step 3.
    await runtime.resume("wiz-seq", { eventType: GATE_SIGNAL, payload: { region: "EMEA" } });
    at = await settle(runtime, "wiz-seq");
    expect((at as { correlationKey?: string }).correlationKey).toBe("detail");

    // Submit the final step → completes.
    await runtime.resume("wiz-seq", {
      eventType: GATE_SIGNAL,
      payload: { reportTitle: "Q3 EMEA" },
    });
    at = await settle(runtime, "wiz-seq");
    expect(at.status).toBe("completed");

    const out = (at as Extract<Settled, { status: "completed" }>).output;
    expect(out?.ok).toBe(true);
    // Every step's values survived to completion and merge into one map.
    expect(collectWizardValues(out?.steps ?? [])).toEqual({
      metric: "Revenue",
      region: "EMEA",
      reportTitle: "Q3 EMEA",
    });
  });
});
