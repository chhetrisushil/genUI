import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ResumeAuthenticator, ResumeEvent, ResumeVerdict } from "@loom/workflow-runtime";
import { GATE_SIGNAL } from "./effects";

// ── K12.2 — an approval resume is authenticated, not merely authorized ───────
// `app.runtime.resume(executionId, { eventType: GATE_SIGNAL, … })` is a plain
// method call: anything holding the runtime can settle a promotion gate. The HTTP
// layer authorizes the VOTER (services/governance.castVote checks membership of
// `approvers` and refuses a non-pending approval), but that check lives one call
// away from the resume and leaves no evidence in the log — so "who approved this
// promotion" was a claim reconstructed from the votes table, not a durable fact.
//
// loom's ResumeAuthenticator closes that: a verified verdict makes the kernel
// append `APPROVAL_GRANTED` alongside the resume, and a rejected one refuses the
// resume BEFORE anything is appended. Until loom's 2026-08-18 runtime this rule
// was unenforceable-in-practice and, worse, silently unchecked — `verify`'s
// suspension-safety rule reads `FlowSpec.suspends`, which had no producer, so the
// K12 finding passed vacuously over genUI. Runner-body reach analysis gave it one,
// and the finding fired.
//
// SHAPE. `ResumeAuthenticator.verify` receives only `{ eventType, payload }` — no
// executionId, no principal. So the evidence has to ride INSIDE the payload:
// castVote mints an HMAC envelope over the decision it just computed
// authoritatively from the durable votes table, and this verifies it. What that
// proves is the useful property: a caller who reaches `runtime.resume` directly
// cannot mint one, because it does not hold the secret.
//
// The envelope never lands in the log. loom runs the authenticator BEFORE the
// ADR 0077 resume-schema parse — deliberately, so "the authenticator must see the
// exact event the caller signed (a Zod transform could reshape it out from under
// a signature)" — and `ApprovalDecision` is a plain `z.object`, which STRIPS
// unknown keys. So `__approval` is verified and then dropped before the append,
// which is the same reasoning loom applies to its own delegation tokens: an
// append-only, archived log is the wrong place for a bearer credential.

/** Where the grant rides on the resume payload. Stripped by `ApprovalDecision`. */
const ENVELOPE = "__approval";

/** Names the recipe in the durable `APPROVAL_GRANTED` fact, so a later reader can
 * tell WHICH scheme verified an approval if this one is ever rotated out. */
const SCHEME = "genui-hmac-sha256-v1";

/** Seconds a grant stays valid. castVote resumes microseconds after minting, so
 * this is a blast-radius bound on a leaked grant, not a real latency budget. */
const TTL_SECONDS = 60;

const SECRET = (() => {
  const fromEnv = process.env.GENUI_APPROVAL_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  // Dev fallback mirrors http/auth.ts: an ephemeral per-boot secret. Safe here
  // BECAUSE a grant is minted and consumed inside one process in one call — it
  // never has to survive a restart or be verifiable by another replica, unlike an
  // auth token. Production should still set it: with a fleet behind a load
  // balancer, a mint and its resume must agree on the secret if castVote is ever
  // split across replicas.
  console.warn(
    "[approval] GENUI_APPROVAL_SECRET not set (or too short) — using an ephemeral " +
      "per-boot secret. Set GENUI_APPROVAL_SECRET in production."
  );
  return randomBytes(32).toString("hex");
})();

interface ApprovalGrant {
  /** The execution this decision was computed for (audited; see `mintApprovalGrant`). */
  executionId: string;
  /** The approval record the votes were tallied from. */
  approvalId: string;
  /** The voter whose ballot REACHED the decision — the one APPROVAL_GRANTED names. */
  actor: string;
  /** Epoch seconds. */
  exp: number;
  sig: string;
}

/** The decision fields the signature covers. Kept structural rather than importing
 * `ApprovalDecision`, so a schema change surfaces here as a type error rather than
 * silently narrowing what is signed. */
interface SignedDecision {
  status: "approved" | "rejected";
  votes: readonly { approver: string; decision: "approve" | "reject" }[];
}

/**
 * Canonical signing material.
 *
 * Built field-by-field rather than by `JSON.stringify`, so the bytes under the
 * signature do not depend on property insertion order — the mint and the verify
 * walk different objects (one constructed, one received) and must agree.
 *
 * Every vote is included, not just the tally: signing only `status` would let a
 * verified decision keep its signature while its recorded roster was rewritten,
 * and the roster is exactly what the log is being asked to prove.
 */
function material(grant: Omit<ApprovalGrant, "sig">, decision: SignedDecision): string {
  const votes = decision.votes.map((v) => `${v.approver}=${v.decision}`).join(",");
  return [
    SCHEME,
    grant.executionId,
    grant.approvalId,
    grant.actor,
    String(grant.exp),
    decision.status,
    votes,
  ].join("\n");
}

function sign(body: string): string {
  return createHmac("sha256", SECRET).update(body).digest("base64url");
}

/**
 * Mint the grant that authenticates ONE approval resume.
 *
 * `executionId` is signed so the grant is bound to the run it settles. loom cannot
 * enforce that binding (verify never sees which execution is being resumed), so
 * the caller performs it — castVote passes the same id it resumes. Signing it
 * anyway is what makes the binding auditable after the fact.
 */
export function mintApprovalGrant(args: {
  executionId: string;
  approvalId: string;
  actor: string;
  decision: SignedDecision;
}): { [ENVELOPE]: ApprovalGrant } {
  const grant = {
    executionId: args.executionId,
    approvalId: args.approvalId,
    actor: args.actor,
    exp: Math.floor(Date.now() / 1000) + TTL_SECONDS,
  };
  return { [ENVELOPE]: { ...grant, sig: sign(material(grant, args.decision)) } };
}

function readGrant(payload: unknown): ApprovalGrant | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  // `Object.hasOwn`, not indexing: a hostile payload could otherwise reach a
  // prototype property and turn a missing envelope into something truthy.
  if (!Object.hasOwn(payload, ENVELOPE)) return undefined;
  const grant = (payload as Record<string, unknown>)[ENVELOPE];
  if (typeof grant !== "object" || grant === null) return undefined;
  const g = grant as Record<string, unknown>;
  if (typeof g.executionId !== "string" || typeof g.approvalId !== "string") return undefined;
  if (typeof g.actor !== "string" || typeof g.sig !== "string") return undefined;
  if (typeof g.exp !== "number") return undefined;
  return g as unknown as ApprovalGrant;
}

/**
 * K12.2 authenticator, wired into `defineConfig({ resumeAuthenticator })`.
 *
 * `verify` runs on EVERY resume, and genUI resumes far more form gates
 * (run-workflow clarification/wizard steps, via services/dashboards.respondToGate)
 * than approval gates — both on `GATE_SIGNAL`, since one gate signal serves every
 * human gate. Those carry no envelope and return `not-applicable`, which is
 * byte-identical to today's behaviour: loom appends no APPROVAL_GRANTED and
 * resumes normally.
 *
 * A payload that DOES carry an envelope must produce a valid one. A form gate
 * whose user-supplied values happen to include an `__approval` key is therefore
 * refused rather than waved through — the fail-closed direction, and the reason
 * the key is `__`-prefixed rather than something a form could plausibly name.
 */
export const approvalAuthenticator: ResumeAuthenticator = {
  verify(event: ResumeEvent): ResumeVerdict {
    if (event.eventType !== GATE_SIGNAL) return { status: "not-applicable" };
    const grant = readGrant(event.payload);
    if (grant === undefined) return { status: "not-applicable" };

    const decision = event.payload as SignedDecision;
    if (decision.status !== "approved" && decision.status !== "rejected") {
      return { status: "rejected", reason: "grant present but the payload is not a decision" };
    }
    if (!Array.isArray(decision.votes)) {
      return { status: "rejected", reason: "grant present but the payload carries no votes" };
    }

    const { sig, ...signed } = grant;
    const expected = sign(material(signed, decision));
    // Length guard first: timingSafeEqual THROWS on unequal lengths rather than
    // returning false, so a truncated signature would surface as a 500 from inside
    // the kernel instead of a clean refusal.
    if (sig.length !== expected.length) {
      return { status: "rejected", reason: "approval grant signature is malformed" };
    }
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return { status: "rejected", reason: "approval grant signature does not verify" };
    }
    if (grant.exp < Math.floor(Date.now() / 1000)) {
      return { status: "rejected", reason: "approval grant expired" };
    }
    return { status: "verified", actor: grant.actor, verifiedBy: SCHEME };
  },
};
