import type { ExperienceWire, ServedExperience } from "@genui/shared";
import type { GenUIClient } from "@genui/ui-sdk";

/** The served Experience a response carries, or null for a legacy-only row (no Blueprint yet). */
export function wireOf(res: ServedExperience): ExperienceWire | null {
  return res.blueprint !== undefined && res.inventory !== undefined && res.dashboard !== undefined
    ? { blueprint: res.blueprint, inventory: res.inventory, dashboard: res.dashboard }
    : null;
}

/**
 * A history entry's Experience (`GET /api/dashboards/:id?checkpointId=`): ITS wire, never the
 * head's. `GenUIClient.getDashboard` takes no checkpoint argument, so the query rides on the
 * path it appends to `/api/dashboards/`; ids are server-minted and encoded regardless. Null when
 * the checkpoint predates Experiences.
 */
export async function fetchCheckpointWire(
  client: Pick<GenUIClient, "getDashboard">,
  dashboardId: string,
  checkpointId: string
): Promise<ExperienceWire | null> {
  const res = await client.getDashboard(
    `${encodeURIComponent(dashboardId)}?checkpointId=${encodeURIComponent(checkpointId)}`
  );
  return wireOf(res);
}
