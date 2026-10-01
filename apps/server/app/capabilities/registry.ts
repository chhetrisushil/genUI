import { CapabilityCatalog, capability$ } from "@loom/capability";
import type { CapabilityDefinition } from "@loom/capability";
import { PlannerRuntime } from "@loom/planner";
import type { RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { GenerateDashboardFlow } from "../flows/generate-dashboard/flow";
import { RefineDashboardFlow } from "../flows/refine-dashboard/flow";
import { RemapComponentFlow } from "../flows/remap-component/flow";
import { RepairExperienceFlow } from "../flows/repair-experience/flow";
import { RepairManifestFlow } from "../flows/repair-manifest/flow";
import { llm } from "../wiring";

// ── Capability registry — the composable authoring layer ─────────────────────
// Each capability = a loom capability$ (intent-addressable metadata over a
// RegisteredFlow) + a genUI OUTPUT CONTRACT telling the spine how the step's
// result composes into persisted artifacts. Registering a new capability is now
// `capability$` + a flow (discovered by `loom gen` into flowModules) — no more
// bespoke prompt/schema/service triad per feature.
//
// NOTE: capability flows are ALSO registered via flowModules (loom.gen.ts), so
// this catalog is NOT passed to defineConfig (that would double-register). It is
// used for planning (route a goal → capabilities), for resolving capabilityId →
// flowId (awaitChild), and for the child supervisor's flow map.

export type OutputContract = "dashboard" | "view" | "doc" | "clarification";

export interface GenuiCapability {
  definition: CapabilityDefinition;
  produces: OutputContract;
}

const CAPABILITIES: GenuiCapability[] = [
  {
    produces: "dashboard",
    definition: capability$({
      id: "build-dashboard",
      name: "Build dashboard",
      intent:
        "Generate a new analytics dashboard from a natural-language request or a product requirements document.",
      tags: ["dashboard", "generate", "create", "analytics", "chart", "report", "build", "new"],
      inputSchema: z.object({}).passthrough(),
      flow: GenerateDashboardFlow,
    }),
  },
  {
    produces: "dashboard",
    definition: capability$({
      id: "refine-dashboard",
      name: "Refine dashboard",
      intent:
        "Modify or refine an existing dashboard: change widgets, filters, layout, or data mappings.",
      tags: ["refine", "modify", "edit", "change", "update", "adjust", "filter", "existing"],
      inputSchema: z.object({}).passthrough(),
      flow: RefineDashboardFlow,
    }),
  },
  {
    produces: "dashboard",
    definition: capability$({
      id: "remap-component",
      name: "Remap component data source",
      intent: "Repoint one widget at a different tool/params and rebuild its data mapping.",
      tags: ["remap", "repoint", "data source", "rebind", "tool"],
      inputSchema: z.object({}).passthrough(),
      flow: RemapComponentFlow,
    }),
  },
  {
    produces: "dashboard",
    definition: capability$({
      id: "repair-manifest",
      name: "Repair data mapping",
      intent: "Repair a widget's reshape script after a backend tool changed shape (schema drift).",
      tags: ["repair", "drift", "reshape", "heal", "fix"],
      inputSchema: z.object({}).passthrough(),
      flow: RepairManifestFlow,
    }),
  },
  {
    produces: "dashboard",
    definition: capability$({
      id: "repair-experience",
      name: "Repair a drifted dashboard head",
      intent:
        "Repair every drifted data mapping of a dashboard's head through the planner after a backend tool changed shape (schema drift).",
      tags: ["repair", "drift", "reshape", "heal", "fix", "experience"],
      inputSchema: z.object({}).passthrough(),
      flow: RepairExperienceFlow,
    }),
  },
];

export const catalog = new CapabilityCatalog();
for (const c of CAPABILITIES) catalog.register(c.definition);

const producesById = new Map(CAPABILITIES.map((c) => [c.definition.id, c.produces]));

/** The output contract a capability produces (how its result composes downstream). */
export function producesOf(capabilityId: string): OutputContract | undefined {
  return producesById.get(capabilityId);
}

/** capabilityId → the flow definition id awaitChild must spawn as a child. */
export function capabilityFlowId(capabilityId: string): string | undefined {
  return catalog.get(capabilityId)?.flow.definition.id;
}

/** Flow-id → RegisteredFlow map for the child supervisor (superviseChildren). */
export function capabilityChildFlows(): Record<string, RegisteredFlow> {
  return Object.fromEntries(catalog.all().map((c) => [c.flow.definition.id, c.flow]));
}

// Planner: goal → ordered plan over the catalog. `llm` is the app's Fallback/
// Offline provider, so planning degrades to the catalog's keyword heuristic when
// the model is unavailable (offline heuristic is pure + replay-safe).
export const planner = new PlannerRuntime({ catalog, provider: llm });
