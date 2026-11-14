import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { type Experience, genesis } from "@loomwork/ui-core";
import { seal } from "@loomwork/ui-core/log";
import { WorkflowRuntime } from "@loomwork/workflow-runtime";
import { describe, expect, it } from "vitest";
import { FLOW_GRANTS } from "../../capabilities/grants";
import {
  type ApplyAuthoringInput,
  ApplyAuthoringOperationFlow,
  type ApplyAuthoringOutput,
  reduceAuthoringOp,
} from "./flow";

const base: Experience = seal(
  genesis({
    experienceId: "bp_1",
    intent: { objective: "x", source: "user" },
    meta: { author: "a", createdAt: "2026-10-11T00:00:00Z", sourceKind: "prompt" },
  })
);
const widget = {
  id: "w1",
  order: "V",
  kind: "semantic" as const,
  type: "metric_card",
  typeVersion: "1.0.0",
  span: 6,
  props: {},
};

async function run(input: ApplyAuthoringInput): Promise<ApplyAuthoringOutput> {
  const eventStore = new InMemoryAsyncEventStore();
  const runtime = new WorkflowRuntime({
    eventStore,
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: new EffectRuntime(),
  });
  runtime.registerFlow(ApplyAuthoringOperationFlow.definition, ApplyAuthoringOperationFlow.runner);
  const handle = await runtime.start(
    ApplyAuthoringOperationFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    input,
    { executionId: "applyauth-test" }
  );
  const state = await handle.waitForCompletion();
  return state.variables._output as ApplyAuthoringOutput;
}

describe("apply-authoring-operation", () => {
  it("is the pure reducer: the flow's output equals reduceAuthoringOp (after the event-log round trip)", async () => {
    const input: ApplyAuthoringInput = {
      base,
      op: { type: "insertNode", parentId: "root", node: widget },
    };
    const direct = reduceAuthoringOp(input);
    const viaFlow = await run(input);
    expect(viaFlow.ok).toBe(true);
    if (!(direct.ok && viaFlow.ok)) return;
    // Sealing canonicalises key order, so the event store's JSONB reordering cannot change identity.
    expect(seal({ ...viaFlow.experience, experienceId: "bp_1" }).versionHash).toBe(
      seal({ ...direct.experience, experienceId: "bp_1" }).versionHash
    );
  });

  it("a refusal is a typed finding in the output, never a throw", async () => {
    const out = await run({ base, op: { type: "removeNode", nodeId: "ghost" } });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.finding.severity).toBe("error");
  });

  it("applyAt's precondition and the strict bind rule are enforced through the flow", async () => {
    const stale = await run({
      base,
      op: { type: "insertNode", parentId: "root", node: widget },
      baseVersion: "sha256:other",
    });
    expect(stale.ok === false && stale.finding.code).toBe("stale-base-version");
  });

  it("never grants declassify (the trust boundary is the call)", async () => {
    const out = await run({ base, op: { type: "declassifyHandle", handle: "h" } });
    expect(out.ok === false && out.finding.code).toBe("declassify-not-allowed");
  });

  it("holds no capability (a pure flow is granted nothing deliberately)", () => {
    expect(FLOW_GRANTS["apply-authoring-operation"]).toEqual([]);
  });
});
