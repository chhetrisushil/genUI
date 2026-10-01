import { t } from "@genui/i18n/browser";
import type { DashboardDetail } from "@genui/shared";
import { client } from "../state.js";

/**
 * `GET /api/dashboards/:id?checkpointId=` — a history entry's OWN wire (its Blueprint, inventory
 * and dashboard fields), never another version's. The SDK's `getDashboard` reads the head only.
 */
export async function getDashboardAt(
  dashboardId: string,
  checkpointId: string
): Promise<DashboardDetail> {
  const token = client.authToken;
  const res = await fetch(
    `/api/dashboards/${encodeURIComponent(dashboardId)}?checkpointId=${encodeURIComponent(checkpointId)}`,
    {
      headers: {
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
        ...(client.shareToken !== undefined && { "x-share-token": client.shareToken }),
        ...(client.locale !== undefined && { "accept-language": client.locale }),
      },
    }
  );
  if (!res.ok) throw new Error(t("Could not load that version ({status})", { status: res.status }));
  return (await res.json()) as DashboardDetail;
}
