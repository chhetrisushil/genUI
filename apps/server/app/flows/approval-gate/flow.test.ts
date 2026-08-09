import { EffectRuntime } from "@loom/effect-runtime";
import { InMemoryAsyncEventStore } from "@loom/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loom/snapshot-runtime";
import { ResumePayloadValidationError, WorkflowRuntime } from "@loom/workflow-runtime";
import { describe, expect, it } from "vitest";
import { GATE_SIGNAL } from "../../human/effects";
import { type ApprovalDecision, ApprovalGateFlow } from "./flow";

// The gate's resume contract (ADR 0077). What matters here is not that Zod works,
// but that the schema matches what services/governance.ts ACTUALLY sends — a schema
// naming fewer fields would strip them from the durable log permanently, and one
// naming more would refuse every real vote. Both directions are asserted below.

const GATE_INPUT = {
  blueprintId: "bp-1",
  versionHash: "v-1",
  reportHash: "r-1",
  requiredQuorum: 2,
  approvers: ["ana", "bo"],
};

/** The exact payload castVote builds once quorum is reached. */
const DECISION: ApprovalDecision = {
  status: "approved",
  votes: [
    { approver: "ana", decision: "approve" },
    { approver: "bo", decision: "approve" },
  ],
};

function build(): { runtime: WorkflowRuntime; eventStore: InMemoryAsyncEventStore } {
  const eventStore = new InMemoryAsyncEventStore();
  const runtime = new WorkflowRuntime({
    eventStore,
    snapshotStore: new InMemoryAsyncSnapshotStore(),
    effectRuntime: new EffectRuntime(),
  });
  runtime.registerFlow(ApprovalGateFlow.definition, ApprovalGateFlow.runner);
  return { runtime, eventStore };
}

async function startParked(runtime: WorkflowRuntime, executionId: string): Promise<void> {
  const handle = await runtime.start(
    ApprovalGateFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    GATE_INPUT,
    { executionId }
  );
  await handle.waitForSuspend();
}

describe("approval-gate — resume payload contract", () => {
  it("records the decision WHOLE — the votes projection survives the parse", async () => {
    const { runtime, eventStore } = build();
    await startParked(runtime, "appr-ok");

    const handle = await runtime.resume("appr-ok", { eventType: GATE_SIGNAL, payload: DECISION });
    await handle.waitForCompletion();

    // In the durable log: the parsed value is what persists, so this is the
    // assertion that the schema is not silently narrowing what governance sent.
    const gate = (await eventStore.read("appr-ok")).find((e) => e.eventType === GATE_SIGNAL);
    expect(gate?.payload).toEqual(DECISION);

    // And out of ctx.suspend, which is the same value — it becomes the flow's output.
    const state = await runtime.loadState("appr-ok");
    expect(state?.status).toBe("completed");
    expect(state?.variables._output).toEqual(DECISION);
  });

  it("refuses a malformed decision BEFORE appending, leaving the gate resumable", async () => {
    const { runtime, eventStore } = build();
    await startParked(runtime, "appr-bad");
    const before = (await eventStore.read("appr-bad")).length;

    await expect(
      runtime.resume("appr-bad", {
        eventType: GATE_SIGNAL,
        // `decision: "maybe"` is not in the enum — the kind of thing a hand-rolled
        // API call or a future caller could send.
        payload: { status: "approved", votes: [{ approver: "ana", decision: "maybe" }] },
      })
    ).rejects.toThrow(ResumePayloadValidationError);

    // Nothing was written, so the execution is untouched and still parked...
    expect((await eventStore.read("appr-bad")).length).toBe(before);
    expect((await runtime.loadState("appr-bad"))?.status).toBe("suspended");

    // ...and a corrected payload still settles it. This is the property that makes
    // refuse-before-append worth having: a bad vote is a retryable mistake rather
    // than a permanent fold input.
    const handle = await runtime.resume("appr-bad", {
      eventType: GATE_SIGNAL,
      payload: DECISION,
    });
    await handle.waitForCompletion();
    expect((await runtime.loadState("appr-bad"))?.variables._output).toEqual(DECISION);
  });

  it("declares the contract on the gate event type governance.ts actually resumes with", () => {
    // ctx.suspend<ApprovalDecision> is a claim erased at runtime; this is the entry
    // that enforces it, keyed by the event type. A schema declared under any other
    // key would silently never run.
    const declared = ApprovalGateFlow.definition.resumeSchemas?.[GATE_SIGNAL];
    expect(declared).toBeDefined();
    expect(declared?.safeParse(DECISION).success).toBe(true);
  });
});
