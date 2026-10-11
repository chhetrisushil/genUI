import { createHash } from "node:crypto";
import type {
  CreateExperimentRequest,
  CreateWidgetExperimentRequest,
  ExperimentResults,
  ExperimentSummary,
  ServeVariantResponse,
  ServedExperience,
} from "@genui/shared";
import { getCheckpoint } from "../store/dashboards";
import * as expStore from "../store/experiments";
import { UserFacingError, buildWidgetVariantCheckpoint } from "./dashboards";

// Native A/B testing (Flow 2 §3.2): two checkpoints of a dashboard as variants
// A and B, deterministic sticky bucketing by user key, exposure + conversion
// counters, and a computed results view.

function toSummary(r: expStore.ExperimentRecord): ExperimentSummary {
  return {
    id: r.id,
    name: r.name,
    dashboardId: r.dashboardId,
    goal: r.goal,
    split: r.split,
    status: r.status,
    createdAt: r.createdAt,
    scope: r.scope,
    ...(r.componentId != null && { componentId: r.componentId }),
  };
}

export async function createExperiment(
  dashboardId: string,
  userId: string,
  req: CreateExperimentRequest
): Promise<ExperimentSummary> {
  for (const cid of [req.variantACheckpointId, req.variantBCheckpointId]) {
    const ckpt = await getCheckpoint(cid);
    if (!ckpt || ckpt.dashboardId !== dashboardId) {
      throw new UserFacingError(`checkpoint ${cid} is not part of this dashboard`, 400);
    }
  }
  const split = Math.max(0, Math.min(100, Math.round(req.split)));
  const rec = await expStore.createExperiment({
    name: req.name,
    dashboardId,
    goal: req.goal,
    split,
    variantACheckpoint: req.variantACheckpointId,
    variantBCheckpoint: req.variantBCheckpointId,
    createdBy: userId,
  });
  return toSummary(rec);
}

export async function createWidgetExperiment(
  dashboardId: string,
  userId: string,
  req: CreateWidgetExperimentRequest
): Promise<ExperimentSummary> {
  const { variantACheckpointId, variantBCheckpointId } = await buildWidgetVariantCheckpoint(
    dashboardId,
    userId,
    req.componentId,
    req.variant
  );
  const rec = await expStore.createExperiment({
    name: req.name,
    dashboardId,
    goal: req.goal,
    split: Math.max(0, Math.min(100, Math.round(req.split))),
    variantACheckpoint: variantACheckpointId,
    variantBCheckpoint: variantBCheckpointId,
    createdBy: userId,
    scope: "widget",
    componentId: req.componentId,
  });
  return toSummary(rec);
}

export async function listExperiments(dashboardId: string): Promise<ExperimentSummary[]> {
  return (await expStore.listExperiments(dashboardId)).map(toSummary);
}

/** The dashboard an experiment belongs to — used by routes to gate access.
 * Returns undefined when the experiment doesn't exist. */
export async function experimentDashboard(experimentId: string): Promise<string | undefined> {
  const exp = await expStore.getExperiment(experimentId);
  return exp?.dashboardId;
}

/** Deterministic bucket in [0,100) from the user key — stable across calls. */
function bucketOf(experimentId: string, userKey: string): number {
  const hex = createHash("sha256").update(`${experimentId}:${userKey}`).digest("hex").slice(0, 8);
  return Number.parseInt(hex, 16) % 100;
}

/** Sticky variant assignment for a user (bucket once, stable thereafter). Does
 * NOT load the (large) checkpoint payload — used by the conversion path. */
async function stickyVariant(exp: expStore.ExperimentRecord, userKey: string): Promise<"A" | "B"> {
  const assigned: "A" | "B" = bucketOf(exp.id, userKey) < exp.split ? "B" : "A"; // split = % to B
  return expStore.assignVariant(exp.id, userKey, assigned);
}

/** Which variant a visitor is bucketed into; the route adds the variant's compiled wire + title. */
export type ServedVariant = Omit<ServeVariantResponse, "title" | keyof ServedExperience>;

export async function serveVariant(experimentId: string, userKey: string): Promise<ServedVariant> {
  const exp = await expStore.getExperiment(experimentId);
  if (!exp) throw new UserFacingError("experiment not found", 404);
  const variant = await stickyVariant(exp, userKey);
  const checkpointId = variant === "A" ? exp.variantACheckpoint : exp.variantBCheckpoint;
  const ckpt = await getCheckpoint(checkpointId);
  if (!ckpt) throw new UserFacingError("variant checkpoint missing", 404);
  return {
    experimentId,
    variant,
    dashboardId: exp.dashboardId,
    checkpointId,
    goal: exp.goal,
  };
}

export async function convert(experimentId: string, userKey: string): Promise<void> {
  const exp = await expStore.getExperiment(experimentId);
  if (!exp) throw new UserFacingError("experiment not found", 404);
  // Only count a conversion for a user who was actually exposed. Reuses the
  // sticky bucket without deserializing the whole variant checkpoint.
  const variant = await stickyVariant(exp, userKey);
  await expStore.recordConversion(experimentId, userKey, variant);
}

export async function results(experimentId: string): Promise<ExperimentResults> {
  const exp = await expStore.getExperiment(experimentId);
  if (!exp) throw new UserFacingError("experiment not found", 404);
  const variants = await expStore.variantResults(experimentId);
  const a = variants.find((v) => v.variant === "A");
  const b = variants.find((v) => v.variant === "B");
  const liftPct =
    a && b && a.rate > 0 ? Math.round(((b.rate - a.rate) / a.rate) * 1000) / 10 : null;
  let leader: ExperimentResults["leader"] = null;
  if (a && b && (a.exposures > 0 || b.exposures > 0)) {
    leader = b.rate > a.rate ? "B" : a.rate > b.rate ? "A" : "tie";
  }
  return { experiment: toSummary(exp), variants, liftPct, leader };
}

export async function setStatus(id: string, status: "running" | "stopped"): Promise<void> {
  await expStore.setExperimentStatus(id, status);
}
