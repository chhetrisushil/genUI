import type { TokenUsage } from "@genui/shared";
import type { Experience, Operation } from "@loom-ui/core";
import type { DriftRecord } from "@loom-ui/hydration";
import type { PlanReport } from "@loom-ui/planner";
import { reviseForDrift } from "@loom-ui/planner";
import { flow$ } from "@loom/core";
import { MCP_INVOKE_TOOL_ID } from "@loom/plugin-mcp";
import { SANDBOX_TOOL_ID } from "@loom/plugin-sandbox";
import type { FlowRunner, RegisteredFlow } from "@loom/workflow-runtime";
import { z } from "zod";
import { catalogFor } from "../../experience/catalog";
import { type DashboardFields, blockingFindings } from "../../experience/convert";
import { LLM_REPAIR } from "../../llm/effects";
import { foldAndRecord } from "../../planner/composed";
import { capabilitiesFromTools } from "../../planner/context";
import { driftReviser } from "../../planner/instance";
import type { ToolInfo } from "../../wiring";
import { reaches$ } from "../declare";

// ── repair-experience — the head's drift repair (vision §8, spec §3.4) ───────
// Hydration found output drift on the head: a reshaping that no longer produces a value the
// widget's contract accepts (or that failed on the tool's output), with the raw sample it
// captured. ONE `ctx.decide` around `reviseForDrift` over GenuiPlanner: the model authors a new
// QuickJS script per drifted handle from that handle's OWN sample, the sandbox proves it against
// genUI's canonical gate and hydration's own value check, and the result is one `prompt`
// operation whose `materialized` primitives are `remapProvider`s. Replaces the per-node
// `repair-manifest` run (kept registered until 6.3, no longer on the request path).

export interface RepairExperienceInput {
  /** The dashboard's owner: resolves widget contracts against the owner's catalogue. */
  userId: string;
  blueprintId: string;
  /** The head being repaired, sealed. */
  experience: Experience;
  fields: DashboardFields;
  /** QuickJS scriptRef → source, for the scripts the head's providers run. */
  scripts: Record<string, string>;
  /** Output-drift records (each handle's raw sample rides on its own record, tainted). */
  drift: DriftRecord[];
  /**
   * Mechanical re-pins of INPUT drift (a tool's schema pin moved; `remapOperation`, no model),
   * folded with the repair so the repaired version is ONE new version of the head.
   */
  pins: Operation[];
  tools: ToolInfo[];
  nowIso: string;
}

export interface RepairExperienceOutput {
  ok: boolean;
  error?: string;
  /** The repaired head, sealed (the pins and the repair folded onto the input). */
  experience?: Experience;
  /** The repair's `remapProvider` operations (the prompt op's materialized primitives). */
  ops?: Extract<Operation, { type: "remapProvider" }>[];
  /** QuickJS scriptRef → source for the scripts the repair introduced. */
  scripts?: Record<string, string>;
  /** Per-handle reasons a drifted handle was left as it was (unsampled, unsupported, failed). */
  unrepaired?: string[];
  tokens?: TokenUsage;
  report?: PlanReport;
}

const runner: FlowRunner<RepairExperienceInput, RepairExperienceOutput> = async (ctx, input) => {
  const revision = await reviseForDrift(
    driftReviser("repair-experience"),
    {
      experience: input.experience,
      drift: input.drift,
      catalog: catalogFor(input.userId),
      capabilities: capabilitiesFromTools(input.tools),
      context: {
        dashboardId: input.blueprintId,
        ownerId: input.userId,
        nowIso: input.nowIso,
        fields: input.fields,
        scripts: input.scripts,
      },
    },
    ctx
  );
  const tokens: TokenUsage =
    revision.report.usage === undefined
      ? { input: 0, output: 0 }
      : { input: revision.report.usage.inputTokens, output: revision.report.usage.outputTokens };
  // Handles left as they were: an error beside no ops fails the revision; beside a repair they
  // are warnings. Either way they drift again on their next load.
  const unrepaired = revision.findings
    .filter((f) => f.code.startsWith("repair-"))
    .map((f) => `${f.code}: ${f.message}`);
  const fail = (error: string): RepairExperienceOutput => ({
    ok: false,
    error,
    unrepaired,
    tokens,
    report: revision.report,
  });
  if (revision.ops.length === 0 || blockingFindings(revision.findings).length > 0)
    return fail(
      revision.findings.find((f) => f.severity === "error")?.message ?? "repair produced nothing"
    );
  const prompt = revision.ops[0] as { materialized?: Operation[] };
  const ops = (prompt.materialized ?? []).filter(
    (o): o is Extract<Operation, { type: "remapProvider" }> => o.type === "remapProvider"
  );
  const folded = foldAndRecord(
    ctx,
    input.experience,
    [...input.pins, ...revision.ops],
    revision.report,
    input.nowIso
  );
  if (!folded.ok) return fail(folded.finding.message);
  return {
    ok: true,
    experience: folded.experience,
    ops,
    scripts: revision.scripts,
    unrepaired,
    tokens,
    report: revision.report,
  };
};

export const RepairExperienceFlow: RegisteredFlow = {
  definition: flow$({
    id: "repair-experience",
    name: "Repair a drifted head through the planner",
    version: "1.0.0",
    inputSchema: z.object({}).passthrough() as unknown as z.ZodType<RepairExperienceInput>,
    outputSchema: z.object({}).passthrough() as unknown as z.ZodType<RepairExperienceOutput>,
    steps: [reaches$(LLM_REPAIR), reaches$(MCP_INVOKE_TOOL_ID), reaches$(SANDBOX_TOOL_ID)],
    effectClass: "model",
  }),
  runner: runner as FlowRunner<unknown, unknown>,
};
