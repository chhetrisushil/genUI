import type { CapabilityRef } from "@loomwork/ui-planner";
import { z } from "zod";
import type { DashboardFields } from "../experience/convert";
import type { ToolInfo } from "../wiring";

/** What the caller records beside the intent (ADR 0092): the owner (per-owner catalogue and validation scope), the dashboard the ops are for, the clock, and the grounding documents. Part of the decision key. */
export const ComposeContext = z.object({
  dashboardId: z.string().min(1).default("conformance"),
  ownerId: z.string().min(1).default("builtins"),
  nowIso: z.string().min(1).default("1970-01-01T00:00:00.000Z"),
  document: z.string().optional(),
  brandGuide: z.string().optional(),
});
export type ComposeContext = z.infer<typeof ComposeContext>;

export const ReviseContext = ComposeContext.extend({
  /** The dashboard fields beside the base Experience (title/views for the current-plan JSON, timeRange re-derived after). */
  fields: z
    .custom<DashboardFields>((v) => typeof v === "object" && v !== null && "title" in v)
    .default({ title: "" }),
  /** QuickJS scriptRef → source, for the current-plan JSON the refine prompt shows. */
  scripts: z.record(z.string()).default({}),
});
export type ReviseContext = z.infer<typeof ReviseContext>;

/** genUI samples its own tools; a capability is offered WITHOUT a sample (loom-ui's `sampleOutput` is the reference planner's pin source, not ours). `handle` is the tool name — genUI's prompts name tools directly. */
export function capabilitiesFromTools(tools: readonly ToolInfo[]): CapabilityRef[] {
  return tools.map((t) => ({
    handle: t.name,
    toolName: t.name,
    toolVersion: "1.0.0",
    toolSchemaHash: t.schemaHash,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

export function toolsFromCapabilities(caps: readonly CapabilityRef[]): ToolInfo[] {
  return caps.map((c) => ({
    name: c.toolName,
    description: c.description ?? "",
    inputSchema: c.inputSchema ?? {},
    schemaHash: c.toolSchemaHash,
  }));
}
