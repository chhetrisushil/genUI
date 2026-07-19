import type { ChangelistInfo, CodegenResult, CodegenTarget } from "@genui/shared";
import { generateCode } from "../codegen/generate";
import * as clStore from "../store/changelists";
import { getHead } from "../store/dashboards";
import { hydrateAll } from "./dashboards";
import { UserFacingError } from "./dashboards";

// Legacy code generation (Flow 2 §3.3): compile the current blueprint into
// standalone frontend code (data snapshot embedded so it renders immediately),
// optionally packaged as a changelist routed to an owning team.

export async function generateForDashboard(
  dashboardId: string,
  userId: string,
  target: CodegenTarget
): Promise<CodegenResult> {
  const head = await getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  const data = await hydrateAll(head, userId);
  return generateCode(head.layout, data, target);
}

export async function createChangelist(
  dashboardId: string,
  userId: string,
  target: CodegenTarget,
  team: string
): Promise<ChangelistInfo> {
  const head = await getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  const data = await hydrateAll(head, userId);
  const result = generateCode(head.layout, data, target);
  return clStore.createChangelist({
    dashboardId,
    title: `Add "${head.layout.title}" dashboard (${target})`,
    target,
    team,
    summary: result.summary,
    files: result.files,
    createdBy: userId,
  });
}

export const listChangelists = clStore.listChangelists;
export const getChangelist = clStore.getChangelist;

export async function mergeChangelist(id: string): Promise<void> {
  await clStore.setChangelistStatus(id, "merged");
}
