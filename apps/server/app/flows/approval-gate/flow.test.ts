import { EffectRuntime } from "@loomwork/effect-runtime";
import { InMemoryAsyncEventStore } from "@loomwork/event-runtime";
import { InMemoryAsyncSnapshotStore } from "@loomwork/snapshot-runtime";
import { ResumePayloadValidationError, WorkflowRuntime } from "@loomwork/workflow-runtime";
import { describe, expect, it } from "vitest";
import { approvalAuthenticator, mintApprovalGrant } from "../../human/approvalGrant";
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

async function startParked(
  runtime: WorkflowRuntime,
  executionId: string,
  input: Record<string, unknown> = GATE_INPUT
): Promise<void> {
  const handle = await runtime.start(
    ApprovalGateFlow as unknown as Parameters<WorkflowRuntime["start"]>[0],
    input,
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

  describe("viewDigest (ADR 0117)", () => {
    const DIGEST = "v2:review-of-version-1";
    const digested = { ...GATE_INPUT, viewDigest: DIGEST };

    it("records the digest on the park, durably", async () => {
      const { runtime } = build();
      await startParked(runtime, "appr-d1", digested);
      expect((await runtime.loadState("appr-d1"))?.suspendedOn?.viewDigest).toBe(DIGEST);
    });

    it("a gate that parked without a digest still records none (replay-compatible)", async () => {
      const { runtime } = build();
      await startParked(runtime, "appr-legacy");
      expect((await runtime.loadState("appr-legacy"))?.suspendedOn?.viewDigest).toBeUndefined();
    });

    it("refuses a resume that does not echo the digest, or echoes a stale one, before appending", async () => {
      const { runtime, eventStore } = build();
      await startParked(runtime, "appr-d2", digested);
      const before = (await eventStore.read("appr-d2")).length;
      for (const payload of [DECISION, { ...DECISION, viewDigest: "v2:review-of-version-0" }]) {
        await expect(
          runtime.resume("appr-d2", { eventType: GATE_SIGNAL, payload })
        ).rejects.toMatchObject({ reason: "view-digest-mismatch" });
      }
      expect((await eventStore.read("appr-d2")).length).toBe(before);
      expect((await runtime.loadState("appr-d2"))?.status).toBe("suspended");
    });

    it("settles on a matching echo, and the log keeps the digest", async () => {
      const { runtime } = build();
      await startParked(runtime, "appr-d3", digested);
      const handle = await runtime.resume("appr-d3", {
        eventType: GATE_SIGNAL,
        payload: { ...DECISION, viewDigest: DIGEST },
      });
      await handle.waitForCompletion();
      expect((await runtime.loadState("appr-d3"))?.variables._output).toEqual({
        ...DECISION,
        viewDigest: DIGEST,
      });
    });
  });

  describe("a grant is bound to its park (real runtime + authenticator)", () => {
    const DIGEST = "v2:d";
    function buildAuthed(): WorkflowRuntime {
      const runtime = new WorkflowRuntime({
        eventStore: new InMemoryAsyncEventStore(),
        snapshotStore: new InMemoryAsyncSnapshotStore(),
        effectRuntime: new EffectRuntime(),
        resumeAuthenticator: approvalAuthenticator,
      });
      runtime.registerFlow(ApprovalGateFlow.definition, ApprovalGateFlow.runner);
      return runtime;
    }
    const grantFor = async (runtime: WorkflowRuntime, id: string) => ({
      ...DECISION,
      viewDigest: DIGEST,
      ...mintApprovalGrant({
        executionId: id,
        approvalId: "appr",
        parkedAtSequence: (await runtime.parkedAtSequence(id)) as number,
        actor: "bo",
        decision: { ...DECISION, viewDigest: DIGEST },
      }),
    });

    it("settles the park it was minted for, and cannot settle another execution's", async () => {
      const runtime = buildAuthed();
      await startParked(runtime, "gate-a", { ...GATE_INPUT, viewDigest: DIGEST });
      await startParked(runtime, "gate-b", { ...GATE_INPUT, viewDigest: DIGEST });

      const forA = await grantFor(runtime, "gate-a");
      await expect(
        runtime.resume("gate-b", { eventType: GATE_SIGNAL, payload: forA })
      ).rejects.toThrow(/another execution/);
      expect((await runtime.loadState("gate-b"))?.status).toBe("suspended");

      const handle = await runtime.resume("gate-a", { eventType: GATE_SIGNAL, payload: forA });
      await handle.waitForCompletion();
      expect((await runtime.loadState("gate-a"))?.status).toBe("completed");
    });

    it("a grant minted for a different park sequence of the same execution is refused", async () => {
      const runtime = buildAuthed();
      await startParked(runtime, "gate-c", { ...GATE_INPUT, viewDigest: DIGEST });
      const real = (await runtime.parkedAtSequence("gate-c")) as number;
      const payload = {
        ...DECISION,
        viewDigest: DIGEST,
        ...mintApprovalGrant({
          executionId: "gate-c",
          approvalId: "appr",
          parkedAtSequence: real + 1,
          actor: "bo",
          decision: { ...DECISION, viewDigest: DIGEST },
        }),
      };
      await expect(runtime.resume("gate-c", { eventType: GATE_SIGNAL, payload })).rejects.toThrow(
        /another park/
      );
      expect((await runtime.loadState("gate-c"))?.status).toBe("suspended");
    });
  });
});
