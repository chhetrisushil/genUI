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

const resumePayload = (overrides: Record<string, unknown> = {}) => ({
  ...decision,
  ...mintApprovalGrant({
    executionId: "exec-1",
    approvalId: "appr-1",
    actor: "grace",
    decision,
  }),
  ...overrides,
});

const verify = (payload: unknown, eventType = GATE_SIGNAL) =>
  approvalAuthenticator.verify({ eventType, payload });

describe("approvalAuthenticator", () => {
  it("verifies a freshly minted grant and names the deciding voter", () => {
    const verdict = verify(resumePayload());
    expect(verdict.status).toBe("verified");
    // The actor is what loom writes into the durable APPROVAL_GRANTED fact.
    expect(verdict).toMatchObject({ actor: "grace", verifiedBy: "genui-hmac-sha256-v1" });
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

  it("treats a structurally malformed envelope as no envelope at all", () => {
    // An envelope missing its fields cannot be verified OR rejected on its merits,
    // so it falls through to not-applicable — and the payload then faces the gate's
    // own resumeSchemas, which is what refuses it. The forgery that MATTERS (a
    // well-formed envelope with a bad signature) is covered below.
    expect(verify({ ...decision, __approval: { sig: "nope" } }).status).toBe("not-applicable");
    expect(verify({ ...decision, __approval: null }).status).toBe("not-applicable");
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
      actor: "grace",
      decision,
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
    expect(parsed).toEqual(decision);
    expect(Object.hasOwn(parsed, "__approval")).toBe(false);
  });
});
