import { timingSafeEqual } from "node:crypto";
import {
  type ClientFloor,
  type PresubmitReport,
  type RegistrySnapshot,
  checkMigratedVocabularyFloor,
} from "@genui/shared";
import { checkExperiencePinFreshness, checkRendererCoverage } from "@genui/shared/governance";
import type { LoomApp } from "@loom/app";
import type { WorkflowRuntime } from "@loom/workflow-runtime";
import { authoringCatalogFor } from "../authoring/catalog";
import { UserFacingError } from "../errors";
import { DEPLOYED_RENDERER_KINDS } from "../experience/deployedKinds";
import {
  type ApprovalDecision,
  ApprovalGateFlow,
  type ApprovalGateInput,
} from "../flows/approval-gate/flow";
import { PresubmitFlow, type PresubmitInput, type PresubmitOutput } from "../flows/presubmit/flow";
import { waitForExecutionChange } from "../http/settle";
import { APPROVAL_EXECUTION_PREFIX, mintApprovalGrant } from "../human/approvalGrant";
import { GATE_SIGNAL } from "../human/effects";
import { APPROVAL_EXECUTION_PREFIX } from "../retention";
import { createOrGetLink, getLinkByBlueprint } from "../store/authoringPublic";
import { getAuthoringVersion, legacyFloorsOf } from "../store/authoringVersions";
import { getLineage } from "../store/blueprintLineage";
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
  listSupersededApprovals,
  listVotes,
  pendingApprovalCandidates,
  putReport,
  recordVote,
  setApprovalStatus,
  supersedePendingApproval,
} from "../store/governance";
import { listToolInfo } from "../wiring";
import { hasSecondPersonApproval, mayReview, mayVote, selfApprovalAllowed } from "./approvalPolicy";
import { authoringPreviewWire } from "./experience";
import { evaluateReleaseLocales, releasePolicy } from "./release-locales";
import { currentReviewDigest, renderingDigest, reviewDigest } from "./reviewDigest";

// ── Governance service: presubmit → approval → promote (design §7/§8) ────────
// The pipeline that gates production: an automated machine-checkable presubmit,
// a durable human-approval suspension bound to content-addressed evidence, and a
// promotion pointer whose advance re-verifies the floor at promote time.
//
// Slice 6.2 / A4b: over the new store (sealed Experiences in `app.authoring_versions`). Authority
// rules that outlive the rehash migration:
//   - a `superseded` approval and an `uncarried` promotion are HISTORY, never authority: promote
//     and rollback cite only `approved` approvals, `getProduction` skips an uncarried newest row,
//     and `authoritativeProduction` additionally requires the cited approval to still be approved
//     for that version;
//   - the migrated vocabulary floor lives in `authoring_hash_map.legacy_floor` (the Experience's
//     own floor is `{types: []}`), so promote reads it there;
//   - a head that carries ANOTHER lineage's experienceId (a fork with no edit yet, or the loser of
//     a shared old hash) is flagged and cannot be submitted or promoted from this lineage.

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

/** The lineage's owner and the version, or a 404 (the route has already authorized the caller). */
async function subjectOf(blueprintId: string, versionHash: string) {
  const [lineage, version] = await Promise.all([
    getLineage(blueprintId),
    getAuthoringVersion(versionHash),
  ]);
  if (!lineage) throw new UserFacingError(`blueprint "${blueprintId}" not found`, 404);
  if (!version) throw new UserFacingError(`version "${versionHash}" not found`, 404);
  return { lineage, version };
}

/**
 * The version belongs to ANOTHER lineage (`experienceId` is inside the hash): a fork's barrier
 * before its first edit, a rebase onto a foreign version with nothing to replay, or the loser of a
 * shared old hash after the A3 rehash. It is the other lineage's artifact: it is flagged in the
 * API and may be neither submitted nor promoted from this one.
 */
export const isForeignVersion = (lineageId: string, version: { experienceId: string }): boolean =>
  version.experienceId !== lineageId;

const FOREIGN_MESSAGE =
  "this version belongs to another lineage (a fork with no edit of its own yet, or a migrated lineage that shared history) — edit it first, or promote it from the lineage it belongs to";

/** Run the presubmit gate against a version and persist the content-addressed report. */
export async function runPresubmit(input: {
  blueprintId: string;
  versionHash: string;
  actor: string;
}): Promise<StoredReport> {
  const { lineage, version } = await subjectOf(input.blueprintId, input.versionHash);
  const registry = await registrySnapshot();
  const presubmitInput: PresubmitInput = {
    experience: version,
    registry,
    ownerId: lineage.ownerId,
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
  const { lineage, version } = await subjectOf(input.blueprintId, input.versionHash);
  if (isForeignVersion(lineage.id, version)) throw new UserFacingError(FOREIGN_MESSAGE, 422);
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
  if (!selfApprovalAllowed() && !approvers.some((a) => a !== input.createdBy))
    throw new UserFacingError(
      "name at least one approver other than yourself (two-person rule; GENUI_ALLOW_SELF_APPROVAL=1 lifts it for single-user installs)",
      422
    );
  const approvalId = newId("appr");
  const executionId = `${APPROVAL_EXECUTION_PREFIX}${approvalId}`;
  const gateInput: ApprovalGateInput = {
    blueprintId: input.blueprintId,
    versionHash: input.versionHash,
    reportHash: report.reportHash,
    requiredQuorum,
    approvers,
    // What the approver will be shown, recorded on the park itself (ADR 0117): the runtime
    // refuses any resume that does not echo it, and castVote re-derives it from storage.
    viewDigest: reviewDigest({
      approvalId,
      blueprintId: input.blueprintId,
      versionHash: input.versionHash,
      reportHash: report.reportHash,
      requiredQuorum,
      approvers,
      rendering: await renderingDigest(lineage),
    }),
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

/** Digests are not secrets, but compare them in constant time anyway: no early-exit oracle. */
function digestsEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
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
  /** The `viewDigest` the approver's client was shown (preview / governance row). REQUIRED. */
  viewDigest: string | undefined;
  comment?: string;
}): Promise<VoteResult> {
  const approval = await getApproval(input.approvalId);
  // A non-approver (and, under the two-person rule, the approval's own creator) gets the SAME 404
  // as an unknown id, BEFORE any status is revealed: the vote route is not an oracle for which
  // approvals exist or what state they are in.
  if (!approval || !mayVote(approval.approvers, approval.createdBy, input.approver))
    throw new UserFacingError("approval not found", 404);
  if (approval.status !== "pending")
    throw new UserFacingError(`approval already ${approval.status}`, 409);

  // ── Approvals are bound to what the approver SAW (loom ADR 0117) ──────────────────────────
  // Every check below runs BEFORE the ballot is recorded, so a refusal leaves no trace and
  // counts for nothing. Fail closed: a vote with no digest is refused outright (there is no
  // "legacy client" — the bundled UIs send it, and an in-flight gate needs nothing special:
  // the expected digest is recomputed from the stored approval, not read from the gate).
  if (typeof input.viewDigest !== "string" || input.viewDigest === "")
    throw new UserFacingError(
      "viewDigest is required — reload the approval and vote on what you were shown",
      400
    );
  const current = await currentReviewDigest(approval);
  if (!digestsEqual(input.viewDigest, current))
    throw new UserFacingError(
      "what you reviewed has changed since you looked at it (the version, or the title or components it is drawn with) — reload and review again; if the owner changed it after submitting, ask them to resubmit",
      409
    );
  // The gate must still be parked on the same proposal, and we need its park identity to bind the
  // settling grant to it. A gate that parked before digests existed records none (accepted: the
  // recomputed digest above already proves the vote matches the stored artifact); a gate that
  // records a DIFFERENT one is stale and cannot be settled by this vote.
  const parked = await app.runtime.loadState(approval.executionId);
  if (parked === null || parked.status !== "suspended")
    throw new UserFacingError("this approval's gate is not awaiting a decision", 409);
  const gateDigest = parked.suspendedOn?.viewDigest;
  if (gateDigest !== undefined && !digestsEqual(gateDigest, current))
    throw new UserFacingError(
      "the approval gate was parked on a different proposal than the one now stored — it cannot be settled",
      409
    );
  // The park identity is a log walk: look it up only when this ballot will settle the approval,
  // and BEFORE recording it so a gate that cannot be located leaves no trace. (A concurrent vote
  // can still turn a predicted non-settling ballot into the settling one; that case looks it up
  // below, after the record.)
  const prior = await listVotes(input.approvalId);
  const willSettle =
    input.decision === "reject" ||
    prior.some((v) => v.decision === "reject") ||
    prior.filter((v) => v.decision === "approve").length + 1 >= approval.requiredQuorum;
  let parkedAtSequence = willSettle
    ? await app.runtime.parkedAtSequence(approval.executionId)
    : undefined;
  if (willSettle && parkedAtSequence === undefined)
    throw new UserFacingError("this approval's gate cannot be located in its log", 409);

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
    parkedAtSequence ??= await app.runtime.parkedAtSequence(approval.executionId);
    if (parkedAtSequence === undefined) {
      // The ballot is recorded but the gate cannot be answered (the race the pre-check cannot
      // close). Leaving the approval pending would wedge it forever: retire it, so the creator
      // sees it must be resubmitted.
      await supersedePendingApproval(input.approvalId);
      throw new UserFacingError(
        "this approval's gate cannot be located in its log, so it was retired — ask the creator to resubmit it",
        409
      );
    }
    const decision: ApprovalDecision = {
      status: final,
      // Echoed for the runtime's own check against the park, and signed into the grant. Only
      // when the gate declared one: a legacy gate's resume stays exactly what it always was.
      ...(gateDigest !== undefined && { viewDigest: current }),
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
        parkedAtSequence,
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

// ── The approver inbox ───────────────────────────────────────────────────────
// What an approver needs to act, and nothing else: no lineage owner, no head, no approver roster,
// no report. Being a LISTED approver is the grant to see that these exist (the vote route already
// lets an external approver act on a lineage they cannot read).

export interface InboxItem {
  approvalId: string;
  lineageId: string;
  lineageTitle: string;
  versionHash: string;
  creatorName: string;
  createdAt: string;
  quorum: number;
  votes: { approver: string; decision: "approve" | "reject" }[];
}

export interface InboxPage {
  items: InboxItem[];
  /** Pass back as `after` for the next page; absent on the last. */
  next?: string;
}

export const INBOX_MAX_LIMIT = 100;
/** Rows fetched per SQL round trip, and the hard cap on rows scanned per request. */
export const INBOX_BATCH = 100;
export const INBOX_SCAN_CAP = 1000;

// created_at::text from Postgres ("2026-10-11 00:00:59.123456+00") or its ISO spelling, then an id.
const CURSOR_AT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;
const CURSOR_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The shape check passes "2026-13-45" or "2026-02-31"; a real calendar instant must round-trip. */
function isRealInstant(at: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(at);
  if (m === null) return false;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
  return (
    t.getUTCFullYear() === y &&
    t.getUTCMonth() === mo - 1 &&
    t.getUTCDate() === d &&
    t.getUTCHours() === h &&
    t.getUTCMinutes() === mi &&
    t.getUTCSeconds() === se
  );
}
export const INBOX_DEFAULT_LIMIT = 25;

const encodeCursor = (at: string, id: string): string =>
  Buffer.from(JSON.stringify({ at, id }), "utf8").toString("base64url");

function decodeCursor(raw: string): { at: string; id: string } {
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as {
      at?: unknown;
      id?: unknown;
    };
    if (
      typeof v.at === "string" &&
      typeof v.id === "string" &&
      CURSOR_AT.test(v.at) &&
      isRealInstant(v.at) &&
      CURSOR_ID.test(v.id)
    )
      return { at: v.at, id: v.id };
  } catch {
    /* falls through */
  }
  throw new UserFacingError("invalid cursor", 400);
}

/**
 * The PENDING approvals `userId` may vote on right now: `castVote`'s rule (`mayVote`) narrowed by
 * `mayReview` (listed or creator, so the opt-out's open list is not discoverable), minus the ones they already voted on (nothing left to do there). The SQL
 * is a coarse prefilter; the exact predicate runs here, over keyset batches, until the page is full.
 */
export async function pendingApprovalsFor(
  userId: string,
  opts: { limit?: number; after?: string } = {}
): Promise<InboxPage> {
  const limit = Math.min(
    Math.max(1, Math.trunc(opts.limit ?? INBOX_DEFAULT_LIMIT)),
    INBOX_MAX_LIMIT
  );
  let cursor = opts.after === undefined ? undefined : decodeCursor(opts.after);
  const items: InboxItem[] = [];
  let last: { at: string; id: string } | undefined;
  let more = false;
  let scanned = 0;
  for (;;) {
    const batch = await pendingApprovalCandidates(
      userId,
      cursor,
      INBOX_BATCH,
      selfApprovalAllowed()
    );
    for (const c of batch) {
      const a = c.approval;
      cursor = { at: c.cursorAt, id: a.id };
      scanned++;
      if (!mayReview(a.approvers, a.createdBy, userId)) continue;
      if (items.length === limit) {
        more = true;
        break;
      }
      items.push({
        approvalId: a.id,
        lineageId: a.blueprintId,
        lineageTitle: c.lineageTitle,
        versionHash: a.versionHash,
        creatorName: c.creatorName,
        createdAt: a.createdAt,
        quorum: a.requiredQuorum,
        votes: c.votes,
      });
      last = cursor;
    }
    if (more || batch.length < INBOX_BATCH) break;
    if (scanned >= INBOX_SCAN_CAP) {
      // Scan budget spent: hand back a cursor at the last row SCANNED so the client continues.
      return { items, next: encodeCursor(cursor?.at ?? "", cursor?.id ?? "") };
    }
  }
  return {
    items,
    ...(more && last !== undefined && { next: encodeCursor(last.at, last.id) }),
  };
}

/**
 * The version an approval binds, drawn for the approver who may vote on it (the same audience the
 * owner's preview draws: the public-compiled Blueprint plus deterministic samples; no hydrate, no
 * lineage content beyond this one version). The SAME 404 as the vote route for an unknown id, a
 * non-approver, the creator (two-person rule) or an approval that is no longer pending.
 */
export async function previewForApprover(input: {
  approvalId: string;
  approver: string;
  locale: string;
}) {
  const approval = await getApproval(input.approvalId);
  if (
    !approval ||
    approval.status !== "pending" ||
    !mayReview(approval.approvers, approval.createdBy, input.approver)
  )
    throw new UserFacingError("approval not found", 404);
  const [lineage, version] = await Promise.all([
    getLineage(approval.blueprintId),
    getAuthoringVersion(approval.versionHash),
  ]);
  if (!lineage || !version) throw new UserFacingError("approval not found", 404);
  return {
    versionHash: approval.versionHash,
    // What this response shows, as one digest: the vote must echo it (castVote).
    viewDigest: await currentReviewDigest(approval),
    ...authoringPreviewWire(version, lineage.ownerId, input.locale, lineage.title),
  };
}

const TWO_PERSON_MESSAGE =
  "this approval has no vote from a listed approver other than its creator — it needs re-approval under the two-person rule";

/**
 * The digest the approvers voted on is recorded in the settled gate's output (`ApprovalDecision`
 * keeps the echoed `viewDigest`). True when the stored approval still digests to it. An approval
 * that settled before digests existed recorded none: it is accepted (stranding every such approval
 * would be worse than the gap, which closes as they are resubmitted).
 */
async function renderInputsUnchanged(a: ApprovalRecord): Promise<boolean> {
  const state = await app.runtime.loadState(a.executionId);
  const voted = (state?.variables?._output as { viewDigest?: unknown } | undefined)?.viewDigest;
  if (typeof voted !== "string") return true;
  return digestsEqual(voted, await currentReviewDigest(a));
}

/** Whether `a` satisfies the two-person rule (always, while the opt-out is on). */
async function twoPersonOk(a: ApprovalRecord): Promise<boolean> {
  if (selfApprovalAllowed()) return true;
  return hasSecondPersonApproval(a, await listVotes(a.id));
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
  const forVersion = approvals.filter(
    (a) => a.versionHash === input.versionHash && a.status === "approved"
  );
  if (forVersion.length === 0)
    throw new UserFacingError(
      "this version has no approved approval — submit and get it approved first",
      422
    );
  // Two-person provenance is re-checked HERE, not only at vote time: an approval created in the
  // opt-out era (or carried by the A3 migration) is not grandfathered.
  let approved: ApprovalRecord | undefined;
  let renderStale = false;
  for (const a of forVersion) {
    if (!(await twoPersonOk(a))) continue;
    // What the approvers were shown must still be what is promoted: the creator can edit the
    // title or a user component after approval. A stale approval is skipped, so a fresh
    // resubmission for the same version still promotes.
    if (!(await renderInputsUnchanged(a))) {
      renderStale = true;
      continue;
    }
    approved = a;
    break;
  }
  if (!approved && renderStale)
    throw new UserFacingError(
      "the title or components this version is drawn with changed since it was approved — resubmit it for approval",
      409
    );
  if (!approved) throw new UserFacingError(TWO_PERSON_MESSAGE, 422);

  const { lineage, version } = await subjectOf(input.blueprintId, input.versionHash);
  if (isForeignVersion(lineage.id, version)) throw new UserFacingError(FOREIGN_MESSAGE, 422);
  const registry = await registrySnapshot();
  // The migrated floor: the Experience's own floor is `{types: []}`, so the check that a version
  // still renders on the deployed client's SDK reads the floor the rehash recorded verbatim.
  for (const legacyFloor of await legacyFloorsOf(input.versionHash)) {
    const floorCheck = checkMigratedVocabularyFloor(
      legacyFloor as { minSdkVersion: string },
      DEPLOYED_CLIENT_FLOOR
    );
    if (floorCheck.status === "fail")
      throw new UserFacingError(
        `promotion blocked — vocabulary floor changed since approval: ${floorCheck.detail}`,
        422
      );
  }
  // And what a floor was for: every node still resolves to a kind the deployed client draws.
  const coverage = checkRendererCoverage(version, {
    catalog: authoringCatalogFor(lineage.ownerId),
    surface: "web",
    kinds: DEPLOYED_RENDERER_KINDS,
  });
  if (coverage.status === "fail")
    throw new UserFacingError(
      `promotion blocked — renderer coverage changed since approval: ${coverage.detail}`,
      422
    );
  const pinCheck = checkExperiencePinFreshness(version, registry);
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
  let twoPersonRefused = false;
  for (const c of candidates) {
    const cited = await getApproval(c.approvalId);
    if (cited && cited.status === "approved" && cited.versionHash === input.versionHash) {
      if (await twoPersonOk(cited)) {
        prior = c;
        break;
      }
      twoPersonRefused = true;
    }
  }
  if (!prior && twoPersonRefused) throw new UserFacingError(TWO_PERSON_MESSAGE, 422);
  if (!prior)
    throw new UserFacingError(
      "cannot roll back: the approval behind that promotion is no longer approved for this version",
      422
    );
  const current = await authoritativeProduction(input.blueprintId);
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
  /** A PENDING approval carries the `viewDigest` a vote on it must echo (absent once settled). */
  approvals: (ApprovalRecord & { votes: VoteRecord[]; viewDigest?: string })[];
  promotions: PromotionRecord[];
  /** The lineage's public-link token, if published (in production). */
  publicToken?: string;
  /** The head carries another lineage's experienceId: it can be neither submitted nor promoted from here. */
  headForeign: boolean;
}

/**
 * The production pointer that is AUTHORITY: the newest promotion (`getProduction` already skips an
 * `uncarried` one) whose cited approval is still `approved` for that very version. A `superseded`
 * approval — or one a migration re-pointed — grants nothing, so a pointer resting on it serves
 * nothing rather than something nobody approved.
 */
export async function authoritativeProduction(
  blueprintId: string
): Promise<PromotionRecord | undefined> {
  const production = await getProduction(blueprintId);
  if (production === undefined) return undefined;
  const cited = await getApproval(production.approvalId);
  if (
    cited === undefined ||
    cited.status !== "approved" ||
    cited.versionHash !== production.versionHash
  )
    return undefined;
  return production;
}

/** `{ viewDigest }` for a pending approval, or `{}` when its version cannot be resolved (the panel
 * then cannot vote on it — fail closed — rather than the whole view failing). */
async function pendingDigest(a: ApprovalRecord): Promise<{ viewDigest?: string }> {
  try {
    return { viewDigest: await currentReviewDigest(a) };
  } catch {
    return {};
  }
}

/** The full governance state for a lineage — for the authoring client's panel. */
export async function governanceView(blueprintId: string): Promise<GovernanceView> {
  const lineage = await getLineage(blueprintId);
  if (!lineage) throw new UserFacingError(`blueprint "${blueprintId}" not found`, 404);
  const approvals = await listApprovals(blueprintId);
  const withVotes = await Promise.all(
    approvals.map(async (a) => ({
      ...a,
      votes: await listVotes(a.id),
      ...(a.status === "pending" && (await pendingDigest(a))),
    }))
  );
  const link = await getLinkByBlueprint(blueprintId);
  const head = await getAuthoringVersion(lineage.headVersion);
  return {
    ...(await authoritativeProduction(blueprintId).then((p) => (p ? { production: p } : {}))),
    ...(await latestReport(lineage.headVersion).then((r) => (r ? { headReport: r } : {}))),
    ...(link ? { publicToken: link.token } : {}),
    approvals: withVotes,
    promotions: await listPromotions(blueprintId),
    headForeign: head !== undefined && isForeignVersion(lineage.id, head),
  };
}

export interface RetireSummary {
  /** `superseded` approvals found. */
  superseded: number;
  /** Parked executions cancelled by this pass. */
  cancelled: number;
  /** Cancellations that threw (left for the next boot). */
  failed: number;
}

/**
 * At boot: cancel the parked approval-gate executions of `superseded` approvals. The A3 rehash
 * supersedes a PENDING approval (its immutable first event binds the OLD (version, report) pair,
 * so a vote would resume it on evidence nobody can resolve any more); the run stays parked until
 * something retires it. `castVote` already refuses a non-pending approval, so this is hygiene —
 * the census and retention stop seeing an execution nobody can answer. Idempotent: a run already
 * terminal (or unknown) is skipped.
 */
export async function retireSupersededApprovals(
  runtime: Pick<WorkflowRuntime, "loadState" | "cancel">,
  log: (message: string) => void = () => {}
): Promise<RetireSummary> {
  const summary: RetireSummary = { superseded: 0, cancelled: 0, failed: 0 };
  for (const a of await listSupersededApprovals()) {
    summary.superseded++;
    try {
      const state = await runtime.loadState(a.executionId);
      if (state === null || state.status !== "suspended") continue;
      if (
        await runtime.cancel(
          a.executionId,
          `retired at boot: approval ${a.id} was superseded by the authoring rehash (its evidence names a version that no longer exists under that hash)`
        )
      ) {
        summary.cancelled++;
        log(`cancelled the parked execution ${a.executionId} of superseded approval ${a.id}`);
      }
    } catch (err) {
      summary.failed++;
      log(`could not cancel ${a.executionId} (approval ${a.id}): ${String(err).slice(0, 200)}`);
    }
  }
  return summary;
}
