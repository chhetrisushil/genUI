import {
  type Blueprint,
  type ClientFloor,
  type PresubmitReport,
  type RegistrySnapshot,
  checkPinFreshness,
  checkVocabularyFloor,
} from "@genui/shared";
import type { LoomApp } from "@loom/app";
import { UserFacingError } from "../errors";
import {
  type ApprovalDecision,
  ApprovalGateFlow,
  type ApprovalGateInput,
} from "../flows/approval-gate/flow";
import { PresubmitFlow, type PresubmitInput, type PresubmitOutput } from "../flows/presubmit/flow";
import { waitForExecutionChange } from "../http/settle";
import { mintApprovalGrant } from "../human/approvalGrant";
import { GATE_SIGNAL } from "../human/effects";
import { createOrGetLink, getLinkByBlueprint } from "../store/authoringPublic";
import { getLineage, getVersion } from "../store/blueprints";
import { newId } from "../store/db";
import {
  type ApprovalRecord,
  type PromotionRecord,
  type StoredReport,
  type VoteRecord,
  appendPromotion,
  createApproval,
  getApproval,
  getProduction,
  latestReport,
  listApprovals,
  listPromotions,
  listVotes,
  putReport,
  recordVote,
  setApprovalStatus,
} from "../store/governance";
import { listToolInfo } from "../wiring";
import { evaluateReleaseLocales, releasePolicy } from "./release-locales";

// ── Governance service: presubmit → approval → promote (design §7/§8) ────────
// The pipeline that gates production: an automated machine-checkable presubmit,
// a durable human-approval suspension bound to content-addressed evidence, and a
// promotion pointer whose advance re-verifies the floor at promote time.

let app: LoomApp;
export function bindGovernanceApp(a: LoomApp): void {
  app = a;
}

/** What the deployed authoring/web client can render (the vocabulary floor). The
 * built-in widget set at the SDK version the client ships. */
const DEPLOYED_CLIENT_FLOOR: ClientFloor = {
  minSdkVersion: "1.0.0",
  components: [
    { name: "metric_card", version: "1.0.0" },
    { name: "timeseries_chart", version: "1.0.0" },
    { name: "bar_chart", version: "1.0.0" },
    { name: "data_table", version: "1.0.0" },
    { name: "status_card", version: "1.0.0" },
  ],
};

/** A point-in-time registry snapshot for the checks. In open-auth mode every
 * principal sees the full tool set, so the least-privilege set defaults to all;
 * under scoped auth this would carry the narrower production-visible subset. */
async function registrySnapshot(): Promise<RegistrySnapshot> {
  const tools = await listToolInfo();
  return { tools: tools.map((t) => ({ name: t.name, schemaHash: t.schemaHash })) };
}

async function runFlowToCompletion<O>(flow: unknown, input: unknown, prefix: string): Promise<O> {
  const executionId = `${prefix}-${newId("exec")}`;
  const handle = await app.runtime.start(
    flow as Parameters<LoomApp["runtime"]["start"]>[0],
    input,
    { executionId }
  );
  const state = await handle.waitForCompletion();
  return state.variables._output as O;
}

/** Run the presubmit gate against a version and persist the content-addressed report. */
export async function runPresubmit(input: {
  blueprintId: string;
  versionHash: string;
  actor: string;
}): Promise<StoredReport> {
  const version = await getVersion(input.versionHash);
  if (!version) throw new UserFacingError(`version "${input.versionHash}" not found`, 404);
  const registry = await registrySnapshot();
  const presubmitInput: PresubmitInput = {
    blueprint: version,
    registry,
    floor: DEPLOYED_CLIENT_FLOOR,
  };
  const out = await runFlowToCompletion<PresubmitOutput>(
    PresubmitFlow,
    presubmitInput,
    "presubmit"
  );
  const report: PresubmitReport = {
    versionHash: input.versionHash,
    checks: out.checks,
    verdict: out.verdict,
    warnings: out.checks.filter((c) => c.status === "warn").length,
  };
  return putReport({ report, blueprintId: input.blueprintId, createdBy: input.actor });
}

export interface SubmitResult {
  ok: boolean;
  error?: string;
  report: StoredReport;
  approval?: ApprovalRecord;
}

/**
 * Submit a version for approval. Presubmit must PASS first (a failing gate can't
 * be submitted). Then a durable approval-gate run is started — it suspends
 * immediately, binding (versionHash, reportHash) in its first event — and the
 * approval record is created pointing at that suspended run.
 */
export async function submitForApproval(input: {
  blueprintId: string;
  versionHash: string;
  createdBy: string;
  requiredQuorum?: number;
  approvers?: string[];
}): Promise<SubmitResult> {
  const report = await runPresubmit({
    blueprintId: input.blueprintId,
    versionHash: input.versionHash,
    actor: input.createdBy,
  });
  if (report.verdict !== "pass") {
    return {
      ok: false,
      error: "presubmit failed — resolve the failing checks before requesting approval",
      report,
    };
  }
  const requiredQuorum = Math.max(1, input.requiredQuorum ?? 1);
  const approvers = input.approvers ?? [];
  const approvalId = newId("appr");
  const executionId = `approval-${approvalId}`;
  const gateInput: ApprovalGateInput = {
    blueprintId: input.blueprintId,
    versionHash: input.versionHash,
    reportHash: report.reportHash,
    requiredQuorum,
    approvers,
  };
  // Start the run and wait until it is durably parked before recording the
  // approval, so a vote can never arrive at a not-yet-suspended execution.
  const handle = await app.runtime.start(
    ApprovalGateFlow as Parameters<LoomApp["runtime"]["start"]>[0],
    gateInput,
    { executionId }
  );
  await handle.waitForSuspend();
  const approval = await createApproval({
    id: approvalId,
    blueprintId: input.blueprintId,
    versionHash: input.versionHash,
    reportHash: report.reportHash,
    requiredQuorum,
    approvers,
    executionId,
    createdBy: input.createdBy,
  });
  return { ok: true, report, approval };
}

export interface VoteResult {
  status: ApprovalRecord["status"];
  votes: VoteRecord[];
}

/**
 * Cast an approval vote. Quorum is computed authoritatively from the durable
 * votes table; when a decision is reached (any reject, or approvals ≥ quorum) the
 * suspended run is resumed once with the final decision and the approval settles.
 */
export async function castVote(input: {
  approvalId: string;
  approver: string;
  decision: "approve" | "reject";
  comment?: string;
}): Promise<VoteResult> {
  const approval = await getApproval(input.approvalId);
  if (!approval) throw new UserFacingError("approval not found", 404);
  if (approval.status !== "pending")
    throw new UserFacingError(`approval already ${approval.status}`, 409);
  if (approval.approvers.length > 0 && !approval.approvers.includes(input.approver)) {
    throw new UserFacingError("you are not an approver for this request", 403);
  }
  try {
    await recordVote({
      approvalId: input.approvalId,
      approver: input.approver,
      decision: input.decision,
      ...(input.comment && { comment: input.comment }),
    });
  } catch (e) {
    if ((e as { code?: string }).code === "23505")
      throw new UserFacingError("you have already voted", 409);
    throw e;
  }

  const votes = await listVotes(input.approvalId);
  const rejected = votes.some((v) => v.decision === "reject");
  const approveCount = votes.filter((v) => v.decision === "approve").length;
  const final: ApprovalRecord["status"] | undefined = rejected
    ? "rejected"
    : approveCount >= approval.requiredQuorum
      ? "approved"
      : undefined;

  if (final) {
    const decision: ApprovalDecision = {
      status: final,
      votes: votes.map((v) => ({ approver: v.approver, decision: v.decision })),
    };
    // Resume the durable suspension with the final decision, then settle. The
    // grant authenticates the resume (K12.2): this is the one place that has
    // computed the tally authoritatively from the durable votes table, so it is
    // the only place entitled to mint one. The envelope is verified and then
    // STRIPPED by the gate's `resumeSchemas`, so it never reaches the log.
    const payload = {
      ...decision,
      ...mintApprovalGrant({
        executionId: approval.executionId,
        approvalId: input.approvalId,
        // The ballot that REACHED the decision — APPROVAL_GRANTED names one actor,
        // and the full roster is already in the recorded decision.
        actor: input.approver,
        decision,
      }),
    };
    // Settle FIRST (`AND status = 'pending'`): a migration may have superseded this approval since
    // the vote was cast, and resuming the run on an approval that is no longer pending would run
    // it as approved while the caller is told 409. A lost settle never resumes.
    if (!(await setApprovalStatus(input.approvalId, final)))
      throw new UserFacingError("approval is no longer pending (it was superseded)", 409);
    // The decision is now durable. If the resume itself fails the error propagates (the approval
    // stays settled; the vote cannot be re-cast, so the parked execution is resumed by an operator).
    await app.runtime.resume(approval.executionId, { eventType: GATE_SIGNAL, payload });
    await waitForExecutionChange(approval.executionId, 5000);
  }
  return { status: final ?? "pending", votes };
}

/**
 * Promote an approved version to production. Requires an APPROVED approval bound
 * to this version, and RE-VERIFIES the vocabulary floor and pin freshness against
 * the CURRENT registry/client floor (both may have moved since approval). The
 * production pointer is append-only, so rollback is just a later pointer move.
 */
export async function promote(input: {
  blueprintId: string;
  versionHash: string;
  actor: string;
}): Promise<PromotionRecord> {
  const approvals = await listApprovals(input.blueprintId);
  const approved = approvals.find(
    (a) => a.versionHash === input.versionHash && a.status === "approved"
  );
  if (!approved)
    throw new UserFacingError(
      "this version has no approved approval — submit and get it approved first",
      422
    );

  const version = (await getVersion(input.versionHash)) as Blueprint;
  const registry = await registrySnapshot();
  const floorCheck = checkVocabularyFloor(version, DEPLOYED_CLIENT_FLOOR);
  if (floorCheck.status === "fail")
    throw new UserFacingError(
      `promotion blocked — vocabulary floor changed since approval: ${floorCheck.detail}`,
      422
    );
  const pinCheck = checkPinFreshness(version, registry);
  if (pinCheck.status === "fail")
    throw new UserFacingError(
      `promotion blocked — tool drift since approval: ${pinCheck.detail}`,
      422
    );

  // Required locales, checked HERE rather than at approval, for the same reason
  // the two checks above are: a translation can regress between approval and
  // promotion, and what matters is the state of the world at the moment
  // something reaches production (PRD §31).
  const policy = releasePolicy();
  if (policy !== undefined) {
    const evaluation = evaluateReleaseLocales(version, policy);
    if (!evaluation.allowed)
      throw new UserFacingError(
        `promotion blocked — required translations are not ready: ${evaluation.blockers.join("; ")}`,
        422
      );
  }

  const promotion = await appendPromotion({
    blueprintId: input.blueprintId,
    versionHash: input.versionHash,
    reportHash: approved.reportHash,
    approvalId: approved.id,
    action: "promote",
    actor: input.actor,
  });
  // Reaching production mints (idempotently) a login-free public link.
  await createOrGetLink(input.blueprintId, input.actor);
  return promotion;
}

/** Roll the production pointer back to a previously promoted version. */
export async function rollback(input: {
  blueprintId: string;
  versionHash: string;
  actor: string;
}): Promise<PromotionRecord> {
  const promotions = await listPromotions(input.blueprintId);
  // Rollback is an authority path: an `uncarried` promotion (the A3 rehash could not prove it) is
  // history, and the approval it cites must still be `approved` (not superseded by a migration).
  const candidates = promotions.filter(
    (p) =>
      p.versionHash === input.versionHash &&
      p.action === "promote" &&
      p.migrationStatus !== "uncarried"
  );
  if (candidates.length === 0)
    throw new UserFacingError("can only roll back to a version that was previously promoted", 422);
  // The first promote whose cited approval is still approved FOR THIS VERSION; an earlier one whose
  // approval was superseded must not shadow a later valid one.
  let prior: PromotionRecord | undefined;
  for (const c of candidates) {
    const cited = await getApproval(c.approvalId);
    if (cited && cited.status === "approved" && cited.versionHash === input.versionHash) {
      prior = c;
      break;
    }
  }
  if (!prior)
    throw new UserFacingError(
      "cannot roll back: the approval behind that promotion is no longer approved for this version",
      422
    );
  const current = await getProduction(input.blueprintId);
  if (current && current.versionHash === input.versionHash)
    throw new UserFacingError("that version is already in production", 409);
  return appendPromotion({
    blueprintId: input.blueprintId,
    versionHash: input.versionHash,
    reportHash: prior.reportHash,
    approvalId: prior.approvalId,
    action: "rollback",
    actor: input.actor,
  });
}

export interface GovernanceView {
  production?: PromotionRecord;
  headReport?: StoredReport;
  approvals: (ApprovalRecord & { votes: VoteRecord[] })[];
  promotions: PromotionRecord[];
  /** The lineage's public-link token, if published (in production). */
  publicToken?: string;
}

/** The full governance state for a lineage — for the authoring client's panel. */
export async function governanceView(blueprintId: string): Promise<GovernanceView> {
  const lineage = await getLineage(blueprintId);
  if (!lineage) throw new UserFacingError(`blueprint "${blueprintId}" not found`, 404);
  const approvals = await listApprovals(blueprintId);
  const withVotes = await Promise.all(
    approvals.map(async (a) => ({ ...a, votes: await listVotes(a.id) }))
  );
  const link = await getLinkByBlueprint(blueprintId);
  return {
    ...(await getProduction(blueprintId).then((p) => (p ? { production: p } : {}))),
    ...(await latestReport(lineage.headVersion).then((r) => (r ? { headReport: r } : {}))),
    ...(link ? { publicToken: link.token } : {}),
    approvals: withVotes,
    promotions: await listPromotions(blueprintId),
  };
}
