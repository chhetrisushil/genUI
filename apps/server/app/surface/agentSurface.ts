import type { A2UIView, AgentSurfaceState } from "@genui/shared";
import { SURFACE_PATCH } from "@loomwork/agent-surface";
import type { EventEnvelope } from "@loomwork/core";
import { pushDashboardEvent } from "../http/sse";
import { appDb } from "../store/db";
import { type A2UIPatch, foldSurface } from "./a2ui";

// ── A2UI durable agent-answer surface (per dashboard) ────────────────────────
// The data-analyst agent authors a rich A2UI panel per analysis by emitting
// loom-native SURFACE_PATCH events (createSurfaceEmitter, in agents/execute.ts).
// Those events are durable on loom's event log only as TRANSPORT; the sole
// authoritative read store is this genUI table, keyed by the domain entity
// (dashboardId) rather than the ephemeral execution — so a panel outlives any
// single run and reloads/restarts fold identically. This is the "emitter bridge":
// loom-native write ergonomics, genUI-native durability. The browser reads the
// folded state; it never touches A2UI (mirrors chat/surface.ts).
//
// State folds to { panels: { [executionId]: A2UIView } }: one panel per analysis,
// keyed by executionId so an at-least-once retry OVERWRITES (op:"merge") the same
// panel instead of duplicating it.

const SURFACE_PREFIX = "agent:";

/** The surface id an agent turn emits to. Namespaced by dashboard so the bridge
 * can recover the dashboard from the SURFACE_PATCH envelope alone — no fragile
 * executionId parsing, no side-channel registry. */
export function agentSurfaceId(dashboardId: string): string {
  return `${SURFACE_PREFIX}${dashboardId}`;
}

/** Build the A2UI panel for a finished analysis: a labelled column carrying the
 * agent's prose answer as literal props (no data binding), so it renders with an
 * empty data model. Deliberately small — richer, tool-driven authoring is the v2
 * seam (the agent emits mid-loop through this identical path). */
export function answerToView(answer: string): A2UIView {
  return {
    nodes: [
      { id: "root", component: "Column", children: ["label", "answer"] },
      { id: "label", component: "Badge", label: "Analyst", tone: "info" },
      { id: "answer", component: "Text", text: answer },
    ],
  };
}

/** Recent panels folded per open. Each patch is one analysis, so bounding the
 * scan bounds both the fold work and the payload — a long-lived dashboard can't
 * degrade every open to O(n). */
const MAX_PANELS = 50;

/** Fold the patch log into the current agent surface for a dashboard (most
 * recent MAX_PANELS analyses). */
export async function getAgentSurface(dashboardId: string): Promise<AgentSurfaceState> {
  const { rows } = await appDb.query(
    `SELECT patch FROM (
       SELECT id, patch FROM app.agent_surface_patches WHERE dashboard_id = $1 ORDER BY id DESC LIMIT $2
     ) recent ORDER BY id ASC`,
    [dashboardId, MAX_PANELS]
  );
  return foldSurface(rows.map((r) => r.patch as A2UIPatch)) as AgentSurfaceState;
}

/** Pure routing decision for the bridge: the dashboard + patches an agent-surface
 * SURFACE_PATCH event should be persisted against, or undefined when the event is
 * not an agent-answer surface (any other event/surface). Kept side-effect-free so
 * the routing (prefix filter, dashboard extraction) is unit-testable without a DB. */
export function agentPatchesFor(
  event: EventEnvelope
): { dashboardId: string; patches: A2UIPatch[] } | undefined {
  if (event.eventType !== SURFACE_PATCH) return undefined;
  const payload = event.payload as { surface?: string; patches?: A2UIPatch[] };
  const surface = payload.surface ?? "";
  if (!surface.startsWith(SURFACE_PREFIX)) return undefined; // not an agent-answer surface
  const dashboardId = surface.slice(SURFACE_PREFIX.length);
  if (dashboardId === "" || !Array.isArray(payload.patches) || payload.patches.length === 0) {
    return undefined;
  }
  return { dashboardId, patches: payload.patches };
}

/** Bridge a loom SURFACE_PATCH event onto the durable per-dashboard store, then
 * push the folded surface live over SSE (all tabs; the client renders it whole
 * and is server-authoritative). A no-op for non-agent surfaces, so the shared
 * onEvent stays cheap for every other event. */
export async function handleAgentSurfacePatch(event: EventEnvelope): Promise<void> {
  const routed = agentPatchesFor(event);
  if (routed === undefined) return;
  const { dashboardId, patches } = routed;
  for (const patch of patches) {
    await appDb.query(
      "INSERT INTO app.agent_surface_patches (dashboard_id, patch) VALUES ($1, $2)",
      [dashboardId, JSON.stringify(patch)]
    );
  }
  const surface = await getAgentSurface(dashboardId);
  const frame = { kind: "agent_surface" as const, dashboardId, surface };
  pushDashboardEvent({ dashboardId, editor: frame, viewer: frame });
}
