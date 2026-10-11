import type { ChangelistInfo, CodegenResult, CodegenTarget } from "@genui/shared";
import { generateCode } from "../codegen/generate";
import { serverI18n } from "../i18n";
import * as clStore from "../store/changelists";
import { getDashboard, getHead } from "../store/dashboards";
import { hydrateAll } from "./dashboards";
import { UserFacingError } from "./dashboards";
import { servedWire } from "./experience";

// Legacy code generation (Flow 2 §3.3): compile the current blueprint into
// standalone frontend code (data snapshot embedded so it renders immediately),
// optionally packaged as a changelist routed to an owning team.
//
// The generator reads the Blueprint the dashboard's owner is served (`servedWire`, in the
// deployment's default locale), never the stored layout (slice 6.2, R1).

/** The head's wire + the data hydrated for `userId`, for the generator. */
async function sourceOf(dashboardId: string, userId: string) {
  const head = await getHead(dashboardId);
  const dash = await getDashboard(dashboardId);
  if (!head || !dash) throw new UserFacingError("dashboard not found", 404);
  const wire = await servedWire(head, dash.ownerId, serverI18n.resolve([]));
  return { wire, data: await hydrateAll(head, userId) };
}

export async function generateForDashboard(
  dashboardId: string,
  userId: string,
  target: CodegenTarget
): Promise<CodegenResult> {
  const { wire, data } = await sourceOf(dashboardId, userId);
  return generateCode(wire, data, target);
}

export async function createChangelist(
  dashboardId: string,
  userId: string,
  target: CodegenTarget,
  team: string
): Promise<ChangelistInfo> {
  const { wire, data } = await sourceOf(dashboardId, userId);
  const result = generateCode(wire, data, target);
  return clStore.createChangelist({
    dashboardId,
    title: `Add "${wire.dashboard.title}" dashboard (${target})`,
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
