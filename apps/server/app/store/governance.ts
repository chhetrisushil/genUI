import { createHash } from "node:crypto";
import { type PresubmitReport, type Verdict, canonicalReportString } from "@genui/shared";
import { appDb, newId } from "./db";

// ── Governance store: presubmit reports, approvals, votes, promotions ────────
// Reports are content-addressed (the evidence bound to an approval); approvals
// bind (version_hash, report_hash) so approving stale evidence is impossible;
// promotions are append-only so the production pointer and its history coexist.

/** The report's content address — sha256 of its canonical (createdAt-free) form. */
export function hashReport(report: PresubmitReport): string {
  return `r_${createHash("sha256").update(canonicalReportString(report)).digest("hex").slice(0, 40)}`;
}

export interface StoredReport extends PresubmitReport {
  reportHash: string;
  blueprintId: string;
  createdBy: string;
}

export async function putReport(input: {
  report: PresubmitReport;
  blueprintId: string;
  createdBy: string;
}): Promise<StoredReport> {
  const reportHash = hashReport(input.report);
  await appDb.query(
    `INSERT INTO app.presubmit_reports (report_hash, blueprint_id, version_hash, verdict, checks, created_by)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (report_hash) DO NOTHING`,
    [
      reportHash,
      input.blueprintId,
      input.report.versionHash,
      input.report.verdict,
      JSON.stringify(input.report.checks),
      input.createdBy,
    ]
  );
  const { rows } = await appDb.query(
    "SELECT created_at FROM app.presubmit_reports WHERE report_hash = $1",
    [reportHash]
  );
  return {
    ...input.report,
    reportHash,
    blueprintId: input.blueprintId,
    createdBy: input.createdBy,
    createdAt: new Date(rows[0].created_at).toISOString(),
  };
}

function toReport(r: Record<string, unknown>): StoredReport {
  return {
    reportHash: r.report_hash as string,
    blueprintId: r.blueprint_id as string,
    versionHash: r.version_hash as string,
    verdict: r.verdict as Verdict,
    checks: r.checks as StoredReport["checks"],
    warnings: (r.checks as StoredReport["checks"]).filter((c) => c.status === "warn").length,
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

export async function getReport(reportHash: string): Promise<StoredReport | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.presubmit_reports WHERE report_hash = $1", [
    reportHash,
  ]);
  return rows[0] ? toReport(rows[0]) : undefined;
}

/** The most recent report for a version — what the client shows and what promote checks. */
export async function latestReport(versionHash: string): Promise<StoredReport | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.presubmit_reports WHERE version_hash = $1 ORDER BY created_at DESC LIMIT 1",
    [versionHash]
  );
  return rows[0] ? toReport(rows[0]) : undefined;
}

export interface ApprovalRecord {
  id: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  status: "pending" | "approved" | "rejected" | "superseded";
  requiredQuorum: number;
  approvers: string[];
  executionId: string;
  createdBy: string;
  createdAt: string;
  decidedAt?: string;
}

function toApproval(r: Record<string, unknown>): ApprovalRecord {
  return {
    id: r.id as string,
    blueprintId: r.blueprint_id as string,
    versionHash: r.version_hash as string,
    reportHash: r.report_hash as string,
    status: r.status as ApprovalRecord["status"],
    requiredQuorum: Number(r.required_quorum),
    approvers: r.approvers as string[],
    executionId: r.execution_id as string,
    createdBy: r.created_by as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.decided_at != null && { decidedAt: new Date(r.decided_at as string).toISOString() }),
  };
}

export async function createApproval(input: {
  id?: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  requiredQuorum: number;
  approvers: string[];
  executionId: string;
  createdBy: string;
}): Promise<ApprovalRecord> {
  const { rows } = await appDb.query(
    `INSERT INTO app.approvals (id, blueprint_id, version_hash, report_hash, required_quorum, approvers, execution_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [
      input.id ?? newId("appr"),
      input.blueprintId,
      input.versionHash,
      input.reportHash,
      input.requiredQuorum,
      JSON.stringify(input.approvers),
      input.executionId,
      input.createdBy,
    ]
  );
  return toApproval(rows[0]);
}

export async function getApproval(id: string): Promise<ApprovalRecord | undefined> {
  const { rows } = await appDb.query("SELECT * FROM app.approvals WHERE id = $1", [id]);
  return rows[0] ? toApproval(rows[0]) : undefined;
}

/** Every `superseded` approval (the A3 rehash supersedes what it could not prove or a pending gate). */
export async function listSupersededApprovals(): Promise<ApprovalRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.approvals WHERE status = 'superseded' ORDER BY created_at ASC"
  );
  return rows.map(toApproval);
}

export async function listApprovals(blueprintId: string): Promise<ApprovalRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.approvals WHERE blueprint_id = $1 ORDER BY created_at DESC",
    [blueprintId]
  );
  return rows.map(toApproval);
}

/** One candidate row of the approver inbox (before the vote predicate is applied). */
export interface InboxCandidate {
  approval: ApprovalRecord;
  lineageTitle: string;
  creatorName: string;
  /** The row's creation instant at full (microsecond) precision: the keyset cursor's time. */
  cursorAt: string;
  votes: { approver: string; decision: "approve" | "reject" }[];
}

/**
 * A keyset page of PENDING approvals that MAY concern `userId`, newest first: the caller is a
 * listed approver (or the list is empty, which only the opt-out lets anyone vote on), has not voted
 * yet, and the version the approval binds still exists. This is a prefilter mirroring `mayReview` per policy
 * — the service still applies the exact predicate on top (it is the authority), so the policy lives in one place.
 * Superseded / settled approvals never match (`status = 'pending'`).
 */
export async function pendingApprovalCandidates(
  userId: string,
  after: { at: string; id: string } | undefined,
  limit: number,
  selfApprovalAllowed = false
): Promise<InboxCandidate[]> {
  const { rows } = await appDb.query(
    `SELECT a.*, a.created_at::text AS cursor_at, l.title AS lineage_title,
            COALESCE(u.name, a.created_by) AS creator_name,
            COALESCE((SELECT json_agg(json_build_object('approver', v.approver, 'decision', v.decision)
                                      ORDER BY v.created_at)
                      FROM app.approval_votes v WHERE v.approval_id = a.id), '[]'::json) AS vote_list
       FROM app.approvals a
       JOIN app.blueprint_lineages l ON l.id = a.blueprint_id
       JOIN app.authoring_versions av ON av.version_hash = a.version_hash
       LEFT JOIN app.users u ON u.id = a.created_by
      WHERE a.status = 'pending'
        AND (
          ($5::boolean AND (a.approvers @> to_jsonb($1::text)
                            OR (jsonb_array_length(a.approvers) = 0 AND a.created_by = $1)))
          OR (NOT $5::boolean AND a.approvers @> to_jsonb($1::text) AND a.created_by <> $1)
        )
        AND NOT EXISTS (SELECT 1 FROM app.approval_votes v WHERE v.approval_id = a.id AND v.approver = $1)
        AND ($2::timestamptz IS NULL OR (a.created_at, a.id) < ($2::timestamptz, $3::text))
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT $4`,
    [userId, after?.at ?? null, after?.id ?? null, limit, selfApprovalAllowed]
  );
  return rows.map((r) => ({
    approval: toApproval(r),
    lineageTitle: r.lineage_title as string,
    creatorName: r.creator_name as string,
    cursorAt: r.cursor_at as string,
    votes: r.vote_list as InboxCandidate["votes"],
  }));
}

/**
 * Settle a PENDING approval. Conditional on `status = 'pending'`: a settle racing the A3 rehash
 * (which supersedes and rewrites the row) must not write `approved` onto it. Returns whether the
 * row was settled; false means it was no longer pending.
 */
export async function setApprovalStatus(
  id: string,
  status: "approved" | "rejected"
): Promise<boolean> {
  const r = await appDb.query(
    "UPDATE app.approvals SET status = $2, decided_at = now() WHERE id = $1 AND status = 'pending'",
    [id, status]
  );
  return (r.rowCount ?? 0) > 0;
}

/** Retire a PENDING approval that can no longer be settled (its gate cannot be located), so it is
 * not left wedged: `superseded` is history, never authority, and the boot sweep cancels its gate.
 * False when it was no longer pending. */
export async function supersedePendingApproval(id: string): Promise<boolean> {
  const r = await appDb.query(
    "UPDATE app.approvals SET status = 'superseded', decided_at = now() WHERE id = $1 AND status = 'pending'",
    [id]
  );
  return (r.rowCount ?? 0) > 0;
}

export interface VoteRecord {
  id: string;
  approvalId: string;
  approver: string;
  decision: "approve" | "reject";
  comment?: string;
  createdAt: string;
}

function toVote(r: Record<string, unknown>): VoteRecord {
  return {
    id: r.id as string,
    approvalId: r.approval_id as string,
    approver: r.approver as string,
    decision: r.decision as VoteRecord["decision"],
    ...(r.comment != null && { comment: r.comment as string }),
    createdAt: new Date(r.created_at as string).toISOString(),
  };
}

/** Record a vote; the UNIQUE(approval_id, approver) constraint blocks double-voting. */
export async function recordVote(input: {
  approvalId: string;
  approver: string;
  decision: "approve" | "reject";
  comment?: string;
}): Promise<VoteRecord> {
  const { rows } = await appDb.query(
    `INSERT INTO app.approval_votes (id, approval_id, approver, decision, comment)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [newId("vote"), input.approvalId, input.approver, input.decision, input.comment ?? null]
  );
  return toVote(rows[0]);
}

export async function listVotes(approvalId: string): Promise<VoteRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.approval_votes WHERE approval_id = $1 ORDER BY created_at ASC",
    [approvalId]
  );
  return rows.map(toVote);
}

export interface PromotionRecord {
  id: string;
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  approvalId: string;
  action: "promote" | "rollback";
  actor: string;
  createdAt: string;
  /** `uncarried`: the A3 rehash could not prove this promotion; it is history, never authority. */
  migrationStatus?: "uncarried";
}

function toPromotion(r: Record<string, unknown>): PromotionRecord {
  return {
    id: r.id as string,
    blueprintId: r.blueprint_id as string,
    versionHash: r.version_hash as string,
    reportHash: r.report_hash as string,
    approvalId: r.approval_id as string,
    action: r.action as PromotionRecord["action"],
    actor: r.actor as string,
    createdAt: new Date(r.created_at as string).toISOString(),
    ...(r.migration_status === "uncarried" && { migrationStatus: "uncarried" as const }),
  };
}

export async function appendPromotion(input: {
  blueprintId: string;
  versionHash: string;
  reportHash: string;
  approvalId: string;
  action: "promote" | "rollback";
  actor: string;
}): Promise<PromotionRecord> {
  const { rows } = await appDb.query(
    `INSERT INTO app.blueprint_promotions (id, blueprint_id, version_hash, report_hash, approval_id, action, actor)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      newId("promo"),
      input.blueprintId,
      input.versionHash,
      input.reportHash,
      input.approvalId,
      input.action,
      input.actor,
    ]
  );
  return toPromotion(rows[0]);
}

/** Current production pointer = the newest promotion/rollback entry (or none). */
export async function getProduction(blueprintId: string): Promise<PromotionRecord | undefined> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.blueprint_promotions WHERE blueprint_id = $1 ORDER BY created_at DESC LIMIT 1",
    [blueprintId]
  );
  // A promotion the rehash migration (A3) could not prove is history only: if the NEWEST row is one,
  // nothing is in production (never silently fall back to an older row the operator moved past).
  if (rows[0]?.migration_status === "uncarried") return undefined;
  return rows[0] ? toPromotion(rows[0]) : undefined;
}

export async function listPromotions(blueprintId: string): Promise<PromotionRecord[]> {
  const { rows } = await appDb.query(
    "SELECT * FROM app.blueprint_promotions WHERE blueprint_id = $1 ORDER BY created_at DESC",
    [blueprintId]
  );
  return rows.map(toPromotion);
}
