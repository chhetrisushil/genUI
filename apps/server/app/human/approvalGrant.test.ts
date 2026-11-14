import type { ResumeVerificationContext } from "@loomwork/workflow-runtime";
import { describe, expect, it, vi } from "vitest";
import { ApprovalDecision } from "../flows/approval-gate/flow";
import { approvalAuthenticator, mintApprovalGrant } from "./approvalGrant";
import { GATE_SIGNAL } from "./effects";

const decision = {
  status: "approved" as const,
  votes: [
    { approver: "ada", decision: "approve" as const },
    { approver: "grace", decision: "approve" as const },
  ],
};

const DIGEST = "v2:abc";

const resumePayload = (overrides: Record<string, unknown> = {}) => ({
  ...decision,
  viewDigest: DIGEST,
  ...mintApprovalGrant({
    executionId: "exec-1",
    approvalId: "appr-1",
    parkedAtSequence: 7,
    actor: "grace",
    decision: { ...decision, viewDigest: DIGEST },
  }),
  ...overrides,
});

/** The park the runtime says it is answering. */
const park = (over: Partial<ResumeVerificationContext> = {}): ResumeVerificationContext => ({
  executionId: "exec-1",
  parkedAtSequence: 7,
  principal: undefined,
  ...over,
});

const verify = (
  payload: unknown,
  eventType = GATE_SIGNAL,
  ...rest: [context?: ResumeVerificationContext | null]
  // `null` = no context at all (a default parameter would swallow an explicit `undefined`).
) =>
  approvalAuthenticator.verify(
    { eventType, payload },
    rest.length === 0 ? park() : (rest[0] ?? undefined)
  );

describe("approvalAuthenticator", () => {
  it("verifies a freshly minted grant and names the deciding voter", () => {
    const verdict = verify(resumePayload());
    expect(verdict.status).toBe("verified");
    // The actor is what loom writes into the durable APPROVAL_GRANTED fact.
    expect(verdict).toMatchObject({ actor: "grace", verifiedBy: "genui-hmac-sha256-v2" });
  });

  it("is not-applicable for the form gates that share GATE_SIGNAL", () => {
    // run-workflow's clarification/wizard gates resume on the same signal with
    // arbitrary form values. They must stay byte-identical to pre-K12 behaviour.
    expect(verify({ timeframe: "30d", focus: "returns" }).status).toBe("not-applicable");
    expect(verify(null).status).toBe("not-applicable");
    expect(verify("a string payload").status).toBe("not-applicable");
  });

  it("is not-applicable for a non-gate event type", () => {
    expect(verify(resumePayload(), "TIMER_FIRED").status).toBe("not-applicable");
  });

  it("REJECTS a malformed envelope rather than treating it as absent", () => {
    // An envelope that claims to be a grant but is not one cannot be waved through as a form
    // payload; on an approval gate, the same payload with NO envelope is refused too (below).
    expect(verify({ ...decision, __approval: { sig: "nope" } }).status).toBe("rejected");
    expect(verify({ ...decision, __approval: null }).status).toBe("rejected");
    expect(verify({ focus: "x", __approval: "y" }).status).toBe("rejected");
  });

  it("an approval gate cannot be settled without a grant (the unvoted-approval attack)", () => {
    const attack = { status: "approved", votes: [], viewDigest: DIGEST };
    const onApprovalGate = park({ executionId: "approval-appr_123" });
    expect(verify(attack, GATE_SIGNAL, onApprovalGate)).toMatchObject({ status: "rejected" });
    expect(verify({ focus: "x" }, GATE_SIGNAL, onApprovalGate).status).toBe("rejected");
    // The same bare payload at a form-gate execution is an ordinary form resume.
    expect(verify(attack, GATE_SIGNAL, park({ executionId: "wiz-1" })).status).toBe(
      "not-applicable"
    );
  });

  it("refuses a forged signature", () => {
    const payload = resumePayload() as Record<string, unknown>;
    const grant = payload.__approval as Record<string, unknown>;
    const verdict = verify({ ...payload, __approval: { ...grant, sig: "x".repeat(43) } });
    expect(verdict).toMatchObject({ status: "rejected" });
  });

  it("refuses a truncated signature instead of throwing", () => {
    // timingSafeEqual throws on unequal lengths; the length guard must catch it
    // so the kernel sees a refusal, not a 500 from inside resume().
    const payload = resumePayload() as Record<string, unknown>;
    const grant = payload.__approval as Record<string, unknown>;
    expect(() => verify({ ...payload, __approval: { ...grant, sig: "short" } })).not.toThrow();
    expect(verify({ ...payload, __approval: { ...grant, sig: "short" } }).status).toBe("rejected");
  });

  it("refuses a roster rewritten under a valid signature", () => {
    // Signing only `status` would let this through — and the roster is exactly
    // what the durable log is being asked to prove.
    const payload = resumePayload();
    const tampered = {
      ...payload,
      votes: [...decision.votes, { approver: "mallory", decision: "approve" as const }],
    };
    expect(verify(tampered)).toMatchObject({ status: "rejected" });
  });

  it("refuses a status flipped under a valid signature", () => {
    expect(verify({ ...resumePayload(), status: "rejected" })).toMatchObject({
      status: "rejected",
    });
  });

  it("refuses a grant minted for another execution or approval", () => {
    // Re-minting under different ids changes the signed material, so a grant
    // cannot be lifted from one promotion gate onto another.
    const other = mintApprovalGrant({
      executionId: "exec-2",
      approvalId: "appr-1",
      parkedAtSequence: 7,
      actor: "grace",
      decision: { ...decision, viewDigest: DIGEST },
    });
    const payload = resumePayload() as Record<string, unknown>;
    const grant = payload.__approval as Record<string, unknown>;
    // Keep the original ids on the wire but carry the other run's signature.
    const verdict = verify({
      ...payload,
      __approval: { ...grant, sig: (other.__approval as { sig: string }).sig },
    });
    expect(verdict).toMatchObject({ status: "rejected" });
  });

  it("a grant for one park cannot settle another park of the same execution", () => {
    // Genuine, unexpired, correctly signed — and for park #7. The runtime says it is answering
    // park #12 (a later park of the same gate), so it must not verify.
    expect(verify(resumePayload(), GATE_SIGNAL, park({ parkedAtSequence: 12 }))).toMatchObject({
      status: "rejected",
      reason: "approval grant was minted for another park",
    });
    expect(verify(resumePayload()).status).toBe("verified");
  });

  it("a grant for one execution cannot settle another (a fork included)", () => {
    expect(verify(resumePayload(), GATE_SIGNAL, park({ executionId: "exec-fork" }))).toMatchObject({
      status: "rejected",
      reason: "approval grant was minted for another execution",
    });
  });

  it("fails closed when the runtime cannot say which park is being answered", () => {
    expect(verify(resumePayload(), GATE_SIGNAL, null).status).toBe("rejected");
    expect(verify(resumePayload(), GATE_SIGNAL, park({ parkedAtSequence: undefined })).status).toBe(
      "rejected"
    );
  });

  it("the echoed viewDigest is signed: swapping it under a valid grant is refused", () => {
    expect(verify(resumePayload({ viewDigest: "v2:other" })).status).toBe("rejected");
    expect(verify(resumePayload({ viewDigest: undefined })).status).toBe("rejected");
    expect(verify(resumePayload({ viewDigest: { x: 1 } })).status).toBe("rejected");
  });

  it("form gates stay not-applicable with a context; with NO context a gate resume fails closed", () => {
    expect(verify({ focus: "x" }).status).toBe("not-applicable");
    expect(verify({ focus: "x" }, GATE_SIGNAL, null).status).toBe("rejected");
    expect(verify(null, GATE_SIGNAL, null).status).toBe("rejected");
    // a different event type is still none of our business
    expect(verify({ focus: "x" }, "TIMER_FIRED", null).status).toBe("not-applicable");
  });

  it("refuses a grant that has aged past its TTL", () => {
    // Minted honestly, then verified from the future: only the clock rejects it,
    // which is what distinguishes this from the tampering cases above.
    const payload = resumePayload();
    expect(verify(payload).status).toBe("verified");
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(Date.now() + 61_000));
      expect(verify(payload)).toMatchObject({
        status: "rejected",
        reason: "approval grant expired",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("the gate's resumeSchemas strips the grant, so it never reaches the log", () => {
    // The whole reason the envelope is safe to put on the wire: loom parses the
    // resume payload AFTER the authenticator, and z.object strips unknown keys.
    const parsed = ApprovalDecision.parse(resumePayload());
    // The echoed digest is kept (the durable record of WHAT was approved); the grant is not.
    expect(parsed).toEqual({ ...decision, viewDigest: DIGEST });
    expect(Object.hasOwn(parsed, "__approval")).toBe(false);
  });
});
