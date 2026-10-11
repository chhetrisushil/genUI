import type { DashboardFields } from "../app/experience/convert";
import { semanticNodes } from "../app/experience/providerView";
import { experienceOf } from "../app/services/experience";
import { getHead } from "../app/store/dashboards";
import { appDb } from "../app/store/db";
import { attachDurableContent } from "../app/store/durableContent";

// ── What an itest asks of a dashboard's head, read off its Experience ────────
// Until 6.3 D1b the itests read a head's widgets from the legacy `layout` column the server
// dual-wrote. That column is no longer written or read, so a test that needs "the head's data
// widgets" (to build a /api/hydrate body, to count widgets, to read the filter catalogue) reads
// the head's sealed Experience - the same single source the server serves from.

export interface HeadWidget {
  id: string;
  type: string;
  /** The provider handle the widget's data is requested by (absent for a static widget). */
  opaqueHandle?: string;
  priority: "P0" | "P1" | "P2";
}

export interface HeadView {
  title: string;
  fields: DashboardFields;
  widgets: HeadWidget[];
  /** The hydrate requests for every data widget, as a client sends them. */
  requests: { componentId: string; opaqueHandle: string; priority: "P0" | "P1" | "P2" }[];
  versionHash: string;
}

let attached = false;
/** The test process reads sealed versions from Postgres, as the server does (once per process). */
export function ensureDurableContent(): void {
  if (attached) return;
  attachDurableContent(appDb);
  attached = true;
}

export async function headView(dashboardId: string): Promise<HeadView> {
  ensureDurableContent();
  const head = await getHead(dashboardId);
  if (head === undefined) throw new Error(`no head for ${dashboardId}`);
  const ce = await experienceOf(head);
  if (ce === undefined) throw new Error(`head ${head.id} of ${dashboardId} has no Experience`);
  const widgets: HeadWidget[] = semanticNodes(ce.experience).map((n) => ({
    id: n.id,
    type: n.type,
    ...(n.binding !== undefined && { opaqueHandle: n.binding.handle }),
    priority: n.binding?.priority ?? "P1",
  }));
  return {
    title: typeof ce.fields.title === "string" ? ce.fields.title : String(ce.fields.title),
    fields: ce.fields,
    widgets,
    requests: widgets.flatMap((w) =>
      w.opaqueHandle === undefined
        ? []
        : [{ componentId: w.id, opaqueHandle: w.opaqueHandle, priority: w.priority }]
    ),
    versionHash: ce.versionHash,
  };
}
