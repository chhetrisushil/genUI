import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type {
  ResumeAuthenticator,
  ResumeEvent,
  ResumeVerdict,
  ResumeVerificationContext,
} from "@loomwork/workflow-runtime";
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
// SHAPE. The evidence rides INSIDE the payload: castVote mints an HMAC envelope over
// the decision it just computed authoritatively from the durable votes table, and
// this verifies it. A caller who reaches `runtime.resume` directly cannot mint one,
// because it does not hold the secret.
//
// PARK BINDING (loom ADR 0117 D2). `verify` also receives the PARK the runtime is
// answering — `{ executionId, parkedAtSequence }`, the sequence of the parking
// EXECUTION_SUSPENDED. The envelope signs both and `verify` compares them to the
// runtime's own values, so a grant is good for exactly ONE park of ONE execution: it
// cannot settle another execution (a fork of the gate included — it has its own id),
// nor a later park of the same one. It also signs the `viewDigest` the vote echoed,
// so the durable fact says WHAT was approved. A grant verified without a park
// context, or for an unlocated park, is refused (fail closed).
//
// WHY NOT loom's `signedResumeAuthenticator`. It would give the same park binding, but
// (1) `GATE_SIGNAL` is shared with every clarification/wizard form gate, and it
// rejects an unsigned event on a listed gate, where this returns `not-applicable` so
// those resumes stay untouched; (2) it models a per-approver key held by the approver,
// whereas here the server mints after tallying the durable votes table (the tally is
// signed too, which a per-event signature over a client-built payload would not give);
// (3) switching schemes would change the `verifiedBy` fact of every future approval for
// no new property. The park binding is the part worth having, and it is ~10 lines here.
//
// The envelope never lands in the log. loom runs the authenticator BEFORE the
// ADR 0077 resume-schema parse — deliberately, so "the authenticator must see the
// exact event the caller signed (a Zod transform could reshape it out from under
// a signature)" — and `ApprovalDecision` is a plain `z.object`, which STRIPS
// unknown keys. So `__approval` is verified and then dropped before the append,
// which is the same reasoning loom applies to its own delegation tokens: an
// append-only, archived log is the wrong place for a bearer credential.

/** The execution-id prefix of every approval-gate run (`approval-<approvalId>`, minted only in
 * services/governance.submitForApproval). The authenticator judges "is this an approval gate" by
 * the id the RUNTIME reports, never by anything in the caller's payload. */
export const APPROVAL_EXECUTION_PREFIX = "approval-";

/** Where the grant rides on the resume payload. Stripped by `ApprovalDecision`. */
const ENVELOPE = "__approval";

/** Names the recipe in the durable `APPROVAL_GRANTED` fact, so a later reader can
 * tell WHICH scheme verified an approval if this one is ever rotated out. */
const SCHEME = "genui-hmac-sha256-v2";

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
  /** Sequence of the EXECUTION_SUSPENDED that parked the gate this decision answers. */
  parkedAtSequence: number;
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
  /** The review digest the settling vote echoed (ADR 0117); signed so it cannot be swapped. */
  viewDigest?: string | undefined;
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
    String(grant.parkedAtSequence),
    grant.actor,
    String(grant.exp),
    decision.status,
    decision.viewDigest ?? "",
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
  /** `runtime.parkedAtSequence(executionId)` — the park this grant may settle. */
  parkedAtSequence: number;
  actor: string;
  decision: SignedDecision;
}): { [ENVELOPE]: ApprovalGrant } {
  const grant = {
    executionId: args.executionId,
    approvalId: args.approvalId,
    parkedAtSequence: args.parkedAtSequence,
    actor: args.actor,
    exp: Math.floor(Date.now() / 1000) + TTL_SECONDS,
  };
  return { [ENVELOPE]: { ...grant, sig: sign(material(grant, args.decision)) } };
}

function hasEnvelopeKey(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && Object.hasOwn(payload, ENVELOPE);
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
  if (typeof g.parkedAtSequence !== "number") return undefined;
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
 * resumes normally — EXCEPT on an approval-gate execution (`approval-` prefix, as
 * reported by the runtime), where a resume without a valid grant is rejected.
 *
 * A payload that DOES carry an envelope must produce a valid one. A form gate
 * whose user-supplied values happen to include an `__approval` key is therefore
 * refused rather than waved through — the fail-closed direction, and the reason
 * the key is `__`-prefixed rather than something a form could plausibly name.
 */
export const approvalAuthenticator: ResumeAuthenticator = {
  verify(event: ResumeEvent, context?: ResumeVerificationContext): ResumeVerdict {
    if (event.eventType !== GATE_SIGNAL) return { status: "not-applicable" };
    const grant = readGrant(event.payload);
    if (grant === undefined) {
      // A payload that CLAIMS an envelope but is malformed is refused, not waved through.
      if (hasEnvelopeKey(event.payload))
        return { status: "rejected", reason: "approval grant is malformed" };
      // An approval gate is settled ONLY with a grant: GATE_SIGNAL is shared with every form gate,
      // so without this a bare `{status:"approved",…}` resume of `approval-<id>` (reachable by any
      // route that resumes an arbitrary executionId) would complete the promotion gate unvoted.
      // No verification context means we cannot tell which execution this answers: fail closed.
      if (context === undefined)
        return { status: "rejected", reason: "a gate resume without a verification context" };
      if (context.executionId.startsWith(APPROVAL_EXECUTION_PREFIX))
        return {
          status: "rejected",
          reason: "an approval gate is settled only with an approval grant",
        };
      return { status: "not-applicable" };
    }

    const decision = event.payload as SignedDecision;
    if (decision.status !== "approved" && decision.status !== "rejected") {
      return { status: "rejected", reason: "grant present but the payload is not a decision" };
    }
    if (!Array.isArray(decision.votes)) {
      return { status: "rejected", reason: "grant present but the payload carries no votes" };
    }

    if (decision.viewDigest !== undefined && typeof decision.viewDigest !== "string") {
      return { status: "rejected", reason: "grant present but the viewDigest is not a string" };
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
    // The park binding. Checked AFTER the signature so a forger learns nothing about the park.
    if (context === undefined || context.parkedAtSequence === undefined) {
      return { status: "rejected", reason: "approval grant cannot be bound to a park" };
    }
    if (grant.executionId !== context.executionId) {
      return { status: "rejected", reason: "approval grant was minted for another execution" };
    }
    if (grant.parkedAtSequence !== context.parkedAtSequence) {
      return { status: "rejected", reason: "approval grant was minted for another park" };
    }
    return { status: "verified", actor: grant.actor, verifiedBy: SCHEME };
  },
};
