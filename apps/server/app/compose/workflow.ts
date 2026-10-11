import { z } from "zod";
import { resolvePath } from "./paths";

// ── WorkflowSpec — the outer "task DAG" (vision: declarative spine) ───────────
// The planner emits a WorkflowSpec: an ordered graph of steps the deterministic
// runtime executes. It is a SUPERSET of a capability plan and a SIBLING of the
// the plan manifest (planner/plan.ts) — NOT a replacement. The manifest stays the inner
// "data DAG" the planner composes (a dashboard's providers serve it LLM-free on every reload); a WorkflowSpec
// step (e.g. build-dashboard) is what PRODUCES a layout + manifest in the first
// place. Today's whole product is a single-step spec whose one step builds a
// dashboard.

export const WORKFLOW_STEP_KINDS = ["capability", "tool", "agent", "gate"] as const;
export type WorkflowStepKind = (typeof WORKFLOW_STEP_KINDS)[number];

export const WorkflowStepSchema = z
  .object({
    /** Unique within the spec; also the step's durable identity + template key. */
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,40}$/),
    kind: z.enum(WORKFLOW_STEP_KINDS),
    /** capabilityId | toolName | agentId, by kind. Not used by "gate" steps. */
    ref: z.string().min(1).optional(),
    /**
     * Static inputs plus dependency templates: a string value of the form
     * "{{steps.<id>.output.<dot.path>}}" is resolved from a prior step's output.
     */
    inputs: z.record(z.unknown()).default({}),
    dependsOn: z.array(z.string()).default([]),
  })
  .superRefine((step, ctx) => {
    // Every kind except "gate" addresses something by ref.
    if (step.kind !== "gate" && (step.ref === undefined || step.ref.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `step "${step.id}" of kind "${step.kind}" requires a ref`,
        path: ["ref"],
      });
    }
  });
export type WorkflowStep = z.infer<typeof WorkflowStepSchema>;

export const WorkflowSpecSchema = z.object({
  goal: z.string().min(1),
  steps: z.array(WorkflowStepSchema).min(1).max(20),
});
export type WorkflowSpec = z.infer<typeof WorkflowSpecSchema>;

const STEP_TEMPLATE = /^\{\{steps\.([^.}]+)\.output\.(.+)\}\}$/;

/** Resolve "{{steps.<id>.output.<path>}}" templates in a step's inputs against
 * completed steps' outputs. Mirrors the manifest's dependency templating so the
 * two DAG layers share one substitution grammar. Non-template values pass through. */
export function resolveStepInputs(
  inputs: Record<string, unknown>,
  stepOutputs: Map<string, unknown>
): Record<string, unknown> {
  const resolveValue = (v: unknown): unknown => {
    if (typeof v === "string") {
      const m = STEP_TEMPLATE.exec(v);
      if (m) return resolvePath(stepOutputs.get(m[1]), m[2]);
      return v;
    }
    if (Array.isArray(v)) return v.map(resolveValue);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolveValue(x)]));
    }
    return v;
  };
  return resolveValue(inputs) as Record<string, unknown>;
}

/** The step id every single-capability spec uses, so callers can find its output. */
export const SINGLE_STEP_ID = "step_1";

/** A one-step workflow that runs a single capability with the given inputs — the
 * bridge that routes a direct flow invocation through the task-DAG spine. The
 * whole flow input goes in `inputs` (run-workflow merges context + inputs). */
export function singleStepSpec(
  goal: string,
  capabilityId: string,
  inputs: Record<string, unknown>
): WorkflowSpec {
  return {
    goal,
    steps: [{ id: SINGLE_STEP_ID, kind: "capability", ref: capabilityId, inputs, dependsOn: [] }],
  };
}

/** The single-step spec that reproduces today's dashboard generation as ONE
 * capability step — the migration bridge that keeps the dashboard product
 * byte-identical while it runs through the new spine. */
export function singleStepDashboardSpec(args: {
  prompt: string;
  document?: string;
  blueprintId: string;
  brandGuide?: string;
}): WorkflowSpec {
  return {
    goal: args.prompt,
    steps: [
      {
        id: "build_dashboard",
        kind: "capability",
        ref: "build-dashboard",
        inputs: {
          prompt: args.prompt,
          ...(args.document !== undefined && { document: args.document }),
          blueprintId: args.blueprintId,
          ...(args.brandGuide !== undefined && { brandGuide: args.brandGuide }),
        },
        dependsOn: [],
      },
    ],
  };
}
