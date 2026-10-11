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
