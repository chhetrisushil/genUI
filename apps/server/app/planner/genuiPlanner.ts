import {
  type CanonicalDataShape,
  type PublicLayoutSchema,
  pruneFilterCatalogue,
} from "@genui/shared";
import {
  type Experience,
  type Finding,
  type Intent,
  genesis,
  validateExperience,
} from "@loom-ui/core";
import type { TransientInvoker } from "@loom-ui/hydration";
import {
  type AttemptTrace,
  type ComposeInput,
  type DecideContext,
  type PlanReport,
  type PlanResult,
  type PlannerUsage,
  isPlannerUsage,
  planDecisionId,
  totalUsage,
} from "@loom-ui/planner";
import type { ContentStore } from "@loom/plugin-content";
import { catalogueDocFor } from "../compose/catalogue";
import { transientExecutor } from "../compose/executor";
import type { PrivateExecutionManifest } from "../compose/manifest";
import {
  type GenerationOutcome,
  type AttemptTrace as GenuiAttempt,
  type PlanDiagnostic,
  summarizeGeneration,
} from "../compose/outcome";
import { deriveDefaultRange } from "../compose/timeRange";
import type { LlmParsed } from "../compose/validate";
import { type PlanValidationResult, validatePlan } from "../compose/validatePlan";
import {
  type DashboardFields,
  artifactsToExperience,
  blockingFindings,
} from "../experience/convert";
import type { GenerateLlmInput } from "../llm/effects";
import { formatToolDocs } from "../wiring";
import { ComposeContext, toolsFromCapabilities } from "./context";
import type { GenuiModel } from "./model";

// ── GenuiPlanner ─────────────────────────────────────────────────────────────
// genUI's prompts, catalogue and plan validation, behind loom-ui's Planner SPI. ONE
// `ctx.decide` per plan: the model calls (through genUI's llm effects, transiently), the tool
// SAMPLES and the sandbox proofs all run inside the decider, so a replayed generation calls
// nothing. The decided value is the whole `DashboardPlan` — ops, findings, the report (usage
// included), the dashboard fields, the first-paint data and the scripts — so a replay serves
// exactly what the live run produced. Partial success (drop the widgets whose wiring failed)
// and the clean/retried/partial outcome stay genUI policy, computed here from the same trace
// the report summarises. One `AttemptTrace` per MODEL CALL (a parse retry is its own attempt),
// so `firstAttemptValid` means what loom-ui's kit says it means: one call, and it parsed.
//
// A model call that THROWS (the llm middleware gave up) rejects the decider: nothing is
// recorded, so a later run of the same decision re-plans — genUI's flows fail the same way.

export const GENUI_PLANNER_SOURCE = "genui.planner";
export const GENUI_PLANNER_POLICY = { id: "genui.generate", version: "1.0.0" } as const;

/**
 * CALLER PRECONDITIONS (C4/C5/H callers):
 * - `input.catalog` MUST be `catalogFor(ownerId)` for the SAME `ownerId` the context carries. The
 *   model is prompted from `catalogueDocFor(ownerId)` but the ops are validated against
 *   `input.catalog`; if the two differ, a kind the model was validly offered can be refused by
 *   validation, and that refusal is NOT retried (it is not a model mistake), so the plan fails.
 * - Gate a returned plan with `blockingFindings(plan.findings)`, NEVER on `severity`: a shipped
 *   plan's findings may carry error-severity findings the conversion rule treats as
 *   non-blocking (e.g. `unresolved-template`, reported per load by hydration).
 */
export interface GenuiPlannerOptions {
  model: GenuiModel;
  /** Samples tools and proves scripts (mcp.invoke / sandbox.eval), transiently. */
  invoker: TransientInvoker;
  /** The content store the invoker's sandbox resolves scriptRefs from (production: `wiring.scripts`): a repaired script is put here before it is proved, and a refine reads missing script sources from it. */
  scripts: ContentStore;
  modelId: string;
  /** Generate passes per plan (each may retry the parse once). Default 2 — genUI's loop. */
  maxAttempts?: number;
}

/**
 * `findings` is the converter's and `validateExperience`'s output for the shipped ops. It can
 * contain error-severity findings that are NOT blocking — callers gate with
 * `blockingFindings(findings)`, never with a severity filter. An empty `ops` with findings is a
 * failed plan.
 */
export interface DashboardPlan extends PlanResult {
  title: string;
  summary: string;
  fields: DashboardFields;
  /** handle → first-paint value from the sample pass. */
  data: Record<string, CanonicalDataShape>;
  /** QuickJS scriptRef → source: the caller persists these before hydration can run them. */
  scripts: Record<string, string>;
  outcome: GenerationOutcome;
}

const err = (code: string, message: string, nodeId?: string): Finding => ({
  code,
  severity: "error",
  message,
  ...(nodeId !== undefined && { nodeId }),
});
const warn = (code: string, message: string): Finding => ({ code, severity: "warn", message });

function diagnosticFindings(result: PlanValidationResult): Finding[] {
  return result.diagnostics.map((d: PlanDiagnostic, i) =>
    err(`genui:${d.kind}`, result.failures[i] ?? d.kind, d.componentId)
  );
}

/**
 * loom-ui's usage rule, applied to what a provider reported through genUI's llm effect.
 * `@loom-ui/planner` exports `isPlannerUsage` (the rule) but not `readReportedUsage` (the
 * defensive read the reference planner uses), so this is that read over the exported rule:
 * `usage` is read exactly ONCE inside a guard (a throwing getter is a refusal, not a failed
 * call), validated with `isPlannerUsage` on a local snapshot of the two counts (each read once,
 * so a getter cannot validate as one value and be recorded as another), -0 normalised to 0.
 * Absent/null ⇒ unreported. Anything else is refused with a `usage-invalid` warning and NOT
 * recorded — a NaN or negative count never reaches the report (NaN does not even survive the
 * JSON the decision is persisted as).
 */
function readUsage(reply: LlmParsed<unknown>): { usage?: PlannerUsage; refused?: true } {
  try {
    const raw: unknown = (reply as { usage?: unknown }).usage;
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object") return { refused: true };
    const { inputTokens, outputTokens } = raw as { inputTokens?: unknown; outputTokens?: unknown };
    const snap = { inputTokens, outputTokens };
    if (!isPlannerUsage(snap)) return { refused: true };
    return {
      usage: {
        inputTokens: (inputTokens as number) + 0,
        outputTokens: (outputTokens as number) + 0,
      },
    };
  } catch {
    return { refused: true };
  }
}

/** loom-ui's definition (checkPlannerConformance): clean on the FIRST call = one call, and it parsed. */
const firstValid = (attempts: readonly AttemptTrace[]): boolean =>
  attempts.length === 1 && attempts[0]?.parsed === true;

const SCRATCH_META: Experience["meta"] = {
  author: "planner",
  createdAt: "1970-01-01T00:00:00Z",
  sourceKind: "scratch",
};

/** Ops are id-based and every genesis has the same root, so materialisation diffs against a scratch lineage. */
export function scratchBase(dashboardId: string, intent: Intent): Experience {
  return genesis({ experienceId: dashboardId, intent, meta: SCRATCH_META });
}

/** `implements Planner` lands with `revise` (Task C4). */
export class GenuiPlanner {
  private readonly maxAttempts: number;
  constructor(private readonly opts: GenuiPlannerOptions) {
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 2);
  }

  private report(decisionId: string, attempts: AttemptTrace[]): PlanReport {
    const usage = totalUsage(attempts);
    return {
      decisionId,
      attempts,
      firstAttemptValid: firstValid(attempts),
      modelId: this.opts.modelId,
      ...(usage !== undefined && { usage }),
    };
  }

  // ── compose ────────────────────────────────────────────────────────────────

  compose(input: ComposeInput, ctx: DecideContext): Promise<PlanResult> {
    return this.composeDashboard(input, ctx).then(({ ops, findings, report }) => ({
      ops,
      findings,
      report,
    }));
  }

  composeDashboard(input: ComposeInput, ctx: DecideContext): Promise<DashboardPlan> {
    const decisionId = planDecisionId("compose", input);
    return ctx.decide(decisionId, () => this.generate(decisionId, input), {
      source: GENUI_PLANNER_SOURCE,
      policy: GENUI_PLANNER_POLICY,
      context: { kind: "compose", catalogId: input.catalog.id, tools: input.capabilities.length },
    });
  }

  private async generate(decisionId: string, input: ComposeInput): Promise<DashboardPlan> {
    const attempts: AttemptTrace[] = [];
    const genuiTrace: GenuiAttempt[] = [];
    // Running total of the usage recorded so far; guards the plan total against overflow
    // (loom-ui's rule: refused, never saturated, so the total stays the exact sum).
    let spent: PlannerUsage = { inputTokens: 0, outputTokens: 0 };
    const call = async (genInput: GenerateLlmInput) => {
      const res = await this.opts.model.generate(genInput);
      const read = readUsage(res);
      const usageFindings: Finding[] = [];
      let usage: PlannerUsage | undefined;
      if (read.refused)
        usageFindings.push(
          warn(
            "usage-invalid",
            "the model reported usage that is not two non-negative integer token counts; it is not recorded"
          )
        );
      else if (read.usage !== undefined) {
        if (
          spent.inputTokens + read.usage.inputTokens > Number.MAX_SAFE_INTEGER ||
          spent.outputTokens + read.usage.outputTokens > Number.MAX_SAFE_INTEGER
        )
          usageFindings.push(
            warn(
              "usage-invalid",
              "the model reported usage that would overflow the plan total past Number.MAX_SAFE_INTEGER; it is not recorded"
            )
          );
        else {
          usage = read.usage;
          spent = {
            inputTokens: spent.inputTokens + usage.inputTokens,
            outputTokens: spent.outputTokens + usage.outputTokens,
          };
        }
      }
      const trace = (parsed: boolean, findings: Finding[]): AttemptTrace => ({
        parsed,
        findings: [...usageFindings, ...findings],
        ...(usage !== undefined && { usage }),
      });
      return { res, trace };
    };
    const failed = (findings: Finding[], outcome?: GenerationOutcome): DashboardPlan => ({
      ops: [],
      findings,
      // `attempts` holds one trace per MODEL CALL — with one exception: a refusal before any
      // model call (an invalid context) records ONE synthetic failed attempt carrying the
      // refusal's findings, so the report is never attempt-less (loom-ui's kit requires one).
      report: this.report(
        decisionId,
        attempts.length > 0 ? attempts : [{ parsed: false, findings }]
      ),
      title: "",
      summary: "",
      fields: { title: "" },
      data: {},
      scripts: {},
      outcome: outcome ?? summarizeGeneration(genuiTrace),
    });
    // The SPI makes `context` optional (the conformance kit sends none): the defaults in
    // ComposeContext apply; a production caller always passes all three (Part H).
    const parsedCtx = ComposeContext.safeParse(input.context ?? {});
    if (!parsedCtx.success)
      return failed([
        err(
          "context-invalid",
          `compose context: ${parsedCtx.error.issues[0]?.message ?? "invalid"}`
        ),
      ]);
    const c = parsedCtx.data;
    const surface = input.surface ?? "web";
    const tools = toolsFromCapabilities(input.capabilities);
    const effectivePrompt =
      c.document !== undefined && c.document.trim().length > 0
        ? `${input.intent.objective}\n\nPRODUCT REQUIREMENTS DOCUMENT (build a dashboard realizing the data/observability needs it describes):\n${c.document.slice(0, 12000)}`
        : input.intent.objective;
    const base: GenerateLlmInput = {
      prompt: effectivePrompt,
      catalogue: catalogueDocFor(c.ownerId),
      toolDocs: formatToolDocs(tools),
      nowIso: c.nowIso,
      ownerId: c.ownerId,
      ...(c.brandGuide !== undefined && { brandGuide: c.brandGuide }),
    };
    const exec = transientExecutor(this.opts.invoker);
    let lastError = "";
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const genInput: GenerateLlmInput =
        attempt === 0 ? base : { ...base, previousError: { error: lastError, raw: "" } };
      let parseRetried = false;
      let { res, trace } = await call(genInput);
      if (!res.ok) {
        // The parse retry is its OWN model call, so its own attempt.
        attempts.push(trace(false, [err("model-output-invalid", res.error)]));
        ({ res, trace } = await call({
          ...genInput,
          previousError: { error: res.error, raw: res.raw },
        }));
        parseRetried = true;
      }
      if (!res.ok) {
        lastError = res.error;
        attempts.push(trace(false, [err("model-output-invalid", res.error)]));
        genuiTrace.push({
          parseRetried,
          planParsed: false,
          widgetsPlanned: 0,
          widgetsValidated: 0,
          diagnostics: [],
        });
        continue;
      }
      const plan = res.value;
      const result = await validatePlan(
        exec,
        plan,
        tools,
        c.dashboardId,
        plan.title,
        c.ownerId,
        c.nowIso,
        `@a${attempt}`
      );
      const last = attempt === this.maxAttempts - 1;
      const kept =
        result.failures.length === 0
          ? result.artifacts
          : last && Object.keys(result.data).length > 0
            ? partial(result)
            : undefined;
      if (kept === undefined) {
        attempts.push(trace(true, diagnosticFindings(result)));
        genuiTrace.push({
          parseRetried,
          planParsed: true,
          widgetsPlanned: plan.components.length,
          widgetsValidated: 0,
          diagnostics: result.diagnostics,
        });
        lastError = `The previous plan failed validation:\n- ${result.failures.join("\n- ")}`;
        continue;
      }
      const dropped = plan.components.length - kept.layout.components.length;
      const timeRange = deriveDefaultRange(kept.manifest.nodes);
      const layout: PublicLayoutSchema = timeRange ? { ...kept.layout, timeRange } : kept.layout;
      // Materialise from genesis (same root as any base, so the ops apply to the dashboard's
      // lineage too) and prove the ops replay AND validate against the caller's catalogue and
      // surface before shipping them — the conversion gate is `blockingFindings`, never a
      // hand-rolled severity filter. PRECONDITION: `input.catalog` is `catalogFor(c.ownerId)`
      // (see GenuiPlannerOptions); otherwise a kind the prompt validly offered can be blocked
      // here, and this gate does not retry.
      const conv = artifactsToExperience({
        dashboardId: c.dashboardId,
        ownerId: c.ownerId,
        layout,
        manifest: kept.manifest,
        intent: input.intent,
        meta: SCRATCH_META,
      });
      const findings: Finding[] = [...conv.findings];
      if (conv.experience !== undefined)
        findings.push(...validateExperience(conv.experience, input.catalog, surface).findings);
      const blocking = blockingFindings(findings);
      const validated = dropped > 0 ? diagnosticFindings(result) : [];
      if (conv.experience === undefined || blocking.length > 0) {
        // A validated plan genUI cannot express as an Experience: not a model problem a retry
        // fixes, so the generation fails here with the converter's findings.
        attempts.push(trace(true, [...validated, ...blocking]));
        genuiTrace.push({
          parseRetried,
          planParsed: true,
          widgetsPlanned: plan.components.length,
          widgetsValidated: 0,
          diagnostics: result.diagnostics,
        });
        const outcome = summarizeGeneration(genuiTrace);
        return failed(
          blocking.length > 0
            ? findings
            : [...findings, err("convert-failed", "the plan did not materialise as an Experience")],
          { ...outcome, result: "failed", widgetsKept: 0 }
        );
      }
      attempts.push(trace(true, validated));
      genuiTrace.push({
        parseRetried,
        planParsed: true,
        widgetsPlanned: plan.components.length,
        widgetsValidated: kept.layout.components.length,
        diagnostics: dropped > 0 ? result.diagnostics : [],
      });
      return {
        ops: conv.ops,
        // May include NON-blocking error-severity findings: callers gate with blockingFindings.
        findings,
        report: this.report(decisionId, attempts),
        title: plan.title,
        summary:
          dropped > 0
            ? `${plan.summary} (I dropped ${dropped} widget(s) whose data wiring failed validation.)`
            : plan.summary,
        fields: conv.fields,
        data: result.data,
        scripts: Object.fromEntries(conv.scripts),
        outcome: summarizeGeneration(genuiTrace),
      };
    }
    return failed([
      err(
        "plan-failed",
        `I couldn't build that dashboard. Last problem: ${lastError.slice(0, 400)}`
      ),
    ]);
  }
}

/** genUI's partial-success policy: keep validated data widgets and every static one; prune the filter catalogue with them. */
function partial(result: PlanValidationResult): {
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
} {
  const goodHandles = new Set(Object.keys(result.data));
  const components = result.artifacts.layout.components.filter(
    (c) => c.opaqueHandle === undefined || goodHandles.has(c.opaqueHandle)
  );
  const filters = pruneFilterCatalogue(
    result.artifacts.layout.filters,
    components.map((c) => c.id)
  );
  return {
    layout: {
      ...result.artifacts.layout,
      components,
      ...(filters === undefined ? {} : { filters }),
    },
    manifest: {
      nodes: result.artifacts.manifest.nodes.filter((n) => goodHandles.has(n.outputHandle)),
    },
  };
}
