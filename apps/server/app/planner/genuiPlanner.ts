import { messageOf } from "@genui/i18n";
import {
  type CanonicalDataShape,
  type PublicLayoutSchema,
  pruneFilterCatalogue,
} from "@genui/shared";
import {
  type Experience,
  type Finding,
  type Intent,
  type Operation,
  type SemanticNode,
  checkKindValue,
  genesis,
  handleKinds,
  replay,
  validateExperience,
  walk,
} from "@loom-ui/core";
import { type TransientInvoker, terminalSteps } from "@loom-ui/hydration";
import {
  type AttemptTrace,
  type ComposeInput,
  type DecideContext,
  type DriftContextEntry,
  type PlanReport,
  type PlanResult,
  type Planner,
  type PlannerUsage,
  type ReviseInput,
  isPlannerUsage,
  planDecisionId,
  totalUsage,
} from "@loom-ui/planner";
import { unwrapTainted } from "@loom/classify";
import type { ContentStore } from "@loom/plugin-content";
import { z } from "zod";
import { catalogueDocFor, widgetEntryFor } from "../compose/catalogue";
import { transientExecutor } from "../compose/executor";
import type { PrivateExecutionManifest } from "../compose/manifest";
import {
  type GenerationOutcome,
  type AttemptTrace as GenuiAttempt,
  type PlanDiagnostic,
  summarizeGeneration,
} from "../compose/outcome";
import { planFromCheckpoint } from "../compose/publicLayout";
import { deriveDefaultRange } from "../compose/timeRange";
import { CanonicalDataShapeSchema, type ComposePlan, type LlmParsed } from "../compose/validate";
import { type PlanValidationResult, validatePlan } from "../compose/validatePlan";
import {
  type DashboardFields,
  artifactsToExperience,
  blockingFindings,
  diffArtifacts,
  experienceToArtifacts,
  fieldsOf,
} from "../experience/convert";
import type { GenerateLlmInput, RefineInput, RepairInput } from "../llm/effects";
import { formatToolDocs } from "../wiring";
import { ComposeContext, ReviseContext, toolsFromCapabilities } from "./context";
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

/**
 * A revision (refine or drift repair): exactly one `prompt` op on success, whose `materialized`
 * primitives replay to the revised dashboard. Same gating rule as `DashboardPlan`: an empty
 * `ops` with findings is a failed revision; otherwise gate with `blockingFindings`.
 */
export interface DashboardRevision extends PlanResult {
  summary: string;
  /** The dashboard fields beside the revised Experience (title kept; time range re-derived). */
  fields: DashboardFields;
  /** handle → value from the sample/proof pass, for the handles the revision changed. */
  data: Record<string, CanonicalDataShape>;
  /** QuickJS scriptRef → source for the scripts the revision introduced. */
  scripts: Record<string, string>;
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

/**
 * One plan's usage accounting: `meter(reply)` reads the reply's usage (`readUsage`) and returns
 * the attempt-trace builder for that call. A running total guards the plan total against
 * overflow (loom-ui's rule: refused, never saturated, so the total stays the exact sum).
 */
function usageMeter(): (
  reply: LlmParsed<unknown>
) => (parsed: boolean, findings: Finding[]) => AttemptTrace {
  let spent: PlannerUsage = { inputTokens: 0, outputTokens: 0 };
  return (reply) => {
    const read = readUsage(reply);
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
    return (parsed, findings) => ({
      parsed,
      findings: [...usageFindings, ...findings],
      ...(usage !== undefined && { usage }),
    });
  };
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

export const GENUI_REVISE_POLICY = { id: "genui.refine", version: "1.0.0" } as const;

/** The `drift` half of what `reviseForDrift` builds (the caller's own context is under `caller`). */
const DriftEntries = z.array(z.object({ handle: z.string().min(1) }).passthrough());

/** The current dashboard in the composer contract, from the Experience (what the refine prompt shows). */
export function planFromExperience(
  exp: Experience,
  fields: DashboardFields,
  scriptSource: (ref: string) => string | undefined
): ComposePlan {
  return projectPlan(exp, fields, scriptSource).plan;
}

function projectPlan(
  exp: Experience,
  fields: DashboardFields,
  scriptSource: (ref: string) => string | undefined
): { plan: ComposePlan; findings: Finding[] } {
  const { layout, manifest, findings } = experienceToArtifacts(exp, fields, scriptSource);
  return { plan: planFromCheckpoint({ label: "", layout, manifest }), findings };
}

/** Every semantic node bound to `handle` (a provider may feed several). */
function bindersOf(exp: Experience, handle: string): SemanticNode[] {
  const out: SemanticNode[] = [];
  walk(exp.root, (n) => {
    if (n.kind === "semantic" && n.binding?.handle === handle) out.push(n);
  });
  return out;
}

export class GenuiPlanner implements Planner {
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
    const meter = usageMeter();
    const call = async (genInput: GenerateLlmInput) => {
      const res = await this.opts.model.generate(genInput);
      return { res, trace: meter(res) };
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

  // ── revise ─────────────────────────────────────────────────────────────────
  // ONE `ctx.decide` per revision, like compose: the model calls, the tool samples, the script
  // puts and the sandbox proofs all run inside the decider, and the decided value is the whole
  // `DashboardRevision`. Two paths, one op: a plain refine (the user's instruction), and a drift
  // repair (`reviseForDrift`'s context: `{ drift, caller }`) — both return exactly one `prompt`
  // op wrapping the primitives. A model call that THROWS rejects the decider (nothing recorded).

  revise(input: ReviseInput, ctx: DecideContext): Promise<PlanResult> {
    return this.reviseDashboard(input, ctx).then(({ ops, findings, report }) => ({
      ops,
      findings,
      report,
    }));
  }

  reviseDashboard(input: ReviseInput, ctx: DecideContext): Promise<DashboardRevision> {
    const decisionId = planDecisionId("revise", {
      versionHash: input.experience.versionHash,
      request: input.request,
      catalog: input.catalog,
      capabilities: input.capabilities,
      ...(input.context !== undefined && { context: input.context }),
      ...(input.surface !== undefined && { surface: input.surface }),
    });
    if (input.experience.versionHash === "")
      return Promise.resolve(
        this.failedRevision(decisionId, [
          err(
            "unsealed-base",
            "revise needs a sealed experience (versionHash is empty); seal it first"
          ),
        ])
      );
    return ctx.decide(decisionId, () => this.refineOrRepair(decisionId, input), {
      source: GENUI_PLANNER_SOURCE,
      policy: GENUI_REVISE_POLICY,
      context: {
        kind: "revise",
        catalogId: input.catalog.id,
        base: input.experience.versionHash,
        scope: input.request.scopeNodeIds?.length ?? 0,
      },
    });
  }

  /** A failed revision: no ops. With no model call made, ONE synthetic failed attempt carries the refusal (the report is never attempt-less). */
  private failedRevision(
    decisionId: string,
    findings: Finding[],
    attempts: AttemptTrace[] = []
  ): DashboardRevision {
    return {
      ops: [],
      findings,
      report: this.report(
        decisionId,
        attempts.length > 0 ? attempts : [{ parsed: false, findings }]
      ),
      summary: "",
      fields: { title: "" },
      data: {},
      scripts: {},
    };
  }

  private async refineOrRepair(decisionId: string, input: ReviseInput): Promise<DashboardRevision> {
    // `reviseForDrift` nests the caller's context under `caller` and adds `drift`; a plain refine
    // passes the caller's context flat.
    const raw = input.context as { drift?: unknown; caller?: unknown } | undefined;
    const isRepair = raw !== null && typeof raw === "object" && "drift" in raw;
    const parsed = ReviseContext.safeParse((isRepair ? raw.caller : input.context) ?? {});
    if (!parsed.success)
      return this.failedRevision(decisionId, [
        err("context-invalid", `revise context: ${parsed.error.issues[0]?.message ?? "invalid"}`),
      ]);
    if (!isRepair) return this.refine(decisionId, input, parsed.data);
    const drift = DriftEntries.safeParse(raw.drift);
    if (!drift.success)
      return this.failedRevision(decisionId, [
        err(
          "context-invalid",
          `revise drift context: ${drift.error.issues[0]?.message ?? "invalid"}`
        ),
      ]);
    return this.repair(
      decisionId,
      input,
      parsed.data,
      drift.data as unknown as DriftContextEntry[]
    );
  }

  private wrap(input: ReviseInput, materialized: Operation[]): Operation {
    return {
      type: "prompt",
      text: input.request.text,
      ...(input.request.scopeNodeIds !== undefined && {
        scopeNodeIds: [...input.request.scopeNodeIds],
      }),
      materialized,
    };
  }

  /**
   * Replay the prompt op on the base and validate the result against the caller's catalogue
   * and surface — the same gate compose applies. Returns every finding; the caller gates with
   * `blockingFindings`.
   */
  private prove(input: ReviseInput, op: Operation): Finding[] {
    const via = replay(input.experience, [op]);
    if (!via.ok) return [via.finding];
    return [...validateExperience(via.value, input.catalog, input.surface ?? "web").findings];
  }

  /** Every QuickJS source the base needs: the caller's map first, then the sandbox's own store (compose's validatePlan already put them there — pre-flight P5). */
  private async sourcesOf(
    exp: Experience,
    given: Record<string, string>
  ): Promise<Map<string, string>> {
    const out = new Map(Object.entries(given));
    const missing = new Set<string>();
    for (const spec of Object.values(exp.providers)) {
      const { engine, scriptRef } = spec.reshaping;
      if (engine === "QuickJS" && !out.has(scriptRef)) missing.add(scriptRef);
    }
    const refs = [...missing];
    const bytes = await Promise.all(
      refs.map((ref) => this.opts.scripts.get({ __loomContent: ref }))
    );
    const decoder = new TextDecoder();
    refs.forEach((ref, i) => {
      const b = bytes[i];
      if (b !== null && b !== undefined) out.set(ref, decoder.decode(b));
    });
    return out;
  }

  private async refine(
    decisionId: string,
    input: ReviseInput,
    c: ReviseContext
  ): Promise<DashboardRevision> {
    const tools = toolsFromCapabilities(input.capabilities);
    const sources = await this.sourcesOf(input.experience, c.scripts);
    const projected = projectPlan(input.experience, c.fields, (ref) => sources.get(ref));
    const projectionBlocking = blockingFindings(projected.findings);
    // A base genUI cannot show the model (e.g. a script neither the caller nor the store has) is
    // refused before any model call: refining a plan the prompt misrepresents would silently
    // drop what it could not show.
    if (projectionBlocking.length > 0) return this.failedRevision(decisionId, projectionBlocking);
    const current = projected.plan;
    const scope = input.request.scopeNodeIds ?? [];
    const instruction =
      scope.length > 0
        ? `The user selected the widget(s) with component id(s) ${scope.join(", ")} as the subject. Apply this to them: ${input.request.text}`
        : input.request.text;
    const base: RefineInput = {
      currentPlanJson: JSON.stringify(current),
      instruction,
      catalogue: catalogueDocFor(c.ownerId),
      toolDocs: formatToolDocs(tools),
      nowIso: c.nowIso,
      ownerId: c.ownerId,
      ...(c.brandGuide !== undefined && { brandGuide: c.brandGuide }),
    };
    // Components whose data wiring the model did NOT touch: validation failures there are
    // pre-existing breakage (backend drift) — not blocking; the head's repair path heals them.
    const currentPlans = new Map(current.components.map((x) => [x.id, JSON.stringify(x.dataPlan)]));
    const exec = transientExecutor(this.opts.invoker);
    const meter = usageMeter();
    const attempts: AttemptTrace[] = [];
    const title = messageOf(c.fields.title);
    let lastError = "";
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      const llmInput: RefineInput =
        attempt === 0 ? base : { ...base, previousError: { error: lastError, raw: "" } };
      let res = await this.opts.model.refine(llmInput);
      let trace = meter(res);
      if (!res.ok) {
        // The parse retry is its OWN model call, so its own attempt.
        attempts.push(trace(false, [err("model-output-invalid", res.error)]));
        res = await this.opts.model.refine({
          ...llmInput,
          previousError: { error: res.error, raw: res.raw },
        });
        trace = meter(res);
      }
      if (!res.ok) {
        lastError = res.error;
        attempts.push(trace(false, [err("model-output-invalid", res.error)]));
        continue;
      }
      const plan = res.value;
      const preexisting = new Set(
        plan.components
          .filter((x) => currentPlans.get(x.id) === JSON.stringify(x.dataPlan))
          .map((x) => x.id)
      );
      const result = await validatePlan(
        exec,
        plan,
        tools,
        c.dashboardId,
        title,
        c.ownerId,
        c.nowIso,
        `@a${attempt}`,
        preexisting
      );
      if (result.failures.length > 0) {
        attempts.push(trace(true, diagnosticFindings(result)));
        lastError = `The previous plan failed validation:\n- ${result.failures.join("\n- ")}`;
        continue;
      }
      // Re-derive the default window (a refine may have changed the widgets' spans).
      const timeRange = deriveDefaultRange(result.artifacts.manifest.nodes);
      const layout: PublicLayoutSchema = timeRange
        ? { ...result.artifacts.layout, timeRange }
        : result.artifacts.layout;
      const d = diffArtifacts(input.experience, {
        dashboardId: c.dashboardId,
        ownerId: c.ownerId,
        layout,
        manifest: result.artifacts.manifest,
      });
      const op = this.wrap(input, d.ops);
      const findings: Finding[] = [...d.findings, ...this.prove(input, op)];
      const blocking = blockingFindings(findings);
      if (blocking.length > 0) {
        // A validated plan genUI cannot express as ops on this base: not a model mistake a
        // retry fixes, so the revision fails here with the converter's findings.
        attempts.push(trace(true, blocking));
        return this.failedRevision(decisionId, findings, attempts);
      }
      attempts.push(trace(true, []));
      if (d.ops.length === 0)
        findings.push(
          warn(
            "no-change",
            "the revision produced no operations; the prompt is recorded with an empty materialisation"
          )
        );
      return {
        ops: [op],
        // May include NON-blocking error-severity findings: callers gate with blockingFindings.
        findings,
        report: this.report(decisionId, attempts),
        summary: plan.summary,
        fields: { ...fieldsOf(layout), title: c.fields.title },
        data: result.data,
        scripts: Object.fromEntries(d.scripts),
      };
    }
    return this.failedRevision(
      decisionId,
      [
        err(
          "plan-failed",
          `I couldn't apply that change. Last problem: ${lastError.slice(0, 400)}`
        ),
      ],
      attempts
    );
  }

  /**
   * Output drift on the head (spec §3.4): per drifted handle, author a new QuickJS reshape over
   * THAT HANDLE'S OWN raw sample, PUT it into the sandbox's content store (the sandbox resolves a
   * scriptRef only through its store — pre-flight P13), prove it there with genUI's canonical
   * gate AND the check hydration runs (`checkKindValue` over every kind the handle feeds,
   * `handleKinds`), and `remapProvider` the handle to it.
   *
   * The sample comes ONLY from the caller's per-handle `observedSamples` (interim, until loom-ui
   * G8 adds the channel to ReviseInput) — never from a capability's `sampleOutput`, which
   * `driftCapabilities` attaches per TOOL: two handles on one tool with different arguments
   * return different outputs, so a tool-level sample cannot say whose output it is. A handle
   * with no sample of its own is reported (`repair-unsampled`), not guessed. The model is
   * told the tool of the provider's single TERMINAL step — the step `executeProvider`
   * reshapes and samples (a dependent widget's first step is its dependency's tool —
   * pre-flight P14 / loom-ui G4); a graph with several terminals is reported, not guessed.
   *
   * An old QuickJS script neither the caller nor the store can supply refuses the whole repair
   * before any model call, as refine does.
   *
   * A handle that cannot be repaired is reported per handle: as an `error` when nothing was
   * repaired (a failed revision, no ops), as a `warn` beside the repairs that succeeded — so a
   * partial repair still ships and the unrepaired handle drifts again on its next load.
   */
  private async repair(
    decisionId: string,
    input: ReviseInput,
    c: ReviseContext,
    drift: readonly DriftContextEntry[]
  ): Promise<DashboardRevision> {
    const handles = [...new Set(drift.map((d) => d.handle))];
    const providerOf = (h: string) =>
      Object.hasOwn(input.experience.providers, h) ? input.experience.providers[h] : undefined;
    const sources = await this.sourcesOf(input.experience, c.scripts);
    const missing = handles.flatMap((h) => {
      const r = providerOf(h)?.reshaping;
      return r?.engine === "QuickJS" && !sources.has(r.scriptRef)
        ? [err("script-missing", `provider ${h}: no source for ${r.scriptRef}`)]
        : [];
    });
    if (missing.length > 0) return this.failedRevision(decisionId, missing);

    const exec = transientExecutor(this.opts.invoker);
    const kindsByHandle = handleKinds(input.experience, input.catalog, input.surface ?? "web");
    const meter = usageMeter();
    const attempts: AttemptTrace[] = [];
    const ops: Operation[] = [];
    const failures: { code: string; message: string; nodeId?: string; handle: string }[] = [];
    const scripts: Record<string, string> = {};
    const data: Record<string, CanonicalDataShape> = {};
    const encoder = new TextEncoder();
    for (const handle of handles) {
      const spec = providerOf(handle);
      const binders = bindersOf(input.experience, handle);
      const node = binders[0];
      const terminals = spec === undefined ? [] : terminalSteps(spec.executionGraph);
      const terminal = terminals.length === 1 ? terminals[0] : undefined;
      const sample = Object.hasOwn(c.observedSamples, handle)
        ? unwrapTainted(c.observedSamples[handle])
        : undefined;
      if (
        spec === undefined ||
        node === undefined ||
        terminal === undefined ||
        sample === undefined
      ) {
        failures.push({
          handle,
          code: "repair-unsampled",
          message: `handle "${handle}": no provider, binder, single terminal step or own raw sample to repair from`,
          ...(node !== undefined && { nodeId: node.id }),
        });
        continue;
      }
      const shapes = new Set(
        binders.map((n) => widgetEntryFor(c.ownerId, n.type)?.canonicalShape || "")
      );
      const entry = widgetEntryFor(c.ownerId, node.type);
      const shapeName = entry?.canonicalShape || undefined;
      const kinds = kindsByHandle.get(handle) ?? [];
      if (shapes.size > 1 || shapeName === undefined || kinds.length === 0) {
        failures.push({
          handle,
          code: "repair-unsupported",
          message: `handle "${handle}": its binders do not consume one canonical shape of a known kind`,
          nodeId: node.id,
        });
        continue;
      }
      const req: RepairInput = {
        tool: terminal.toolName,
        oldScript:
          spec.reshaping.engine === "QuickJS" ? (sources.get(spec.reshaping.scriptRef) ?? "") : "",
        contract: entry?.shape ?? `a CanonicalDataShape with "type": "${shapeName}"`,
        rawSampleJson: JSON.stringify(sample).slice(0, 6000),
      };
      let lastError = "";
      let done = false;
      for (let attempt = 0; attempt < this.maxAttempts && !done; attempt++) {
        const res = await this.opts.model.repair(
          attempt === 0 ? req : { ...req, previousError: { error: lastError, raw: "" } }
        );
        const trace = meter(res);
        if (!res.ok) {
          lastError = res.error;
          attempts.push(trace(false, [err("model-output-invalid", res.error)]));
          continue;
        }
        const script = res.value.reshapeScript;
        // The sandbox resolves a scriptRef through ITS content store: put the source first.
        // A script that then FAILS its proof stays in the store — content-addressed, referenced
        // by nothing, so it is garbage only (never served: no provider points at it).
        const scriptRef = (await this.opts.scripts.put(encoder.encode(script))).__loomContent;
        try {
          const shaped = await exec.sandboxOne(
            { scriptRef: { __loomContent: scriptRef }, input: sample },
            `repair@${handle}#${attempt}`
          );
          const out = CanonicalDataShapeSchema.safeParse(shaped);
          if (!out.success || out.data.type !== shapeName) {
            lastError = out.success
              ? `script returned shape "${out.data.type}" but the widget needs "${shapeName}"`
              : `script output failed the canonical gate: ${JSON.stringify(out.error.issues).slice(0, 600)}`;
            attempts.push(trace(true, [err("genui:invalidCanonicalShape", lastError, node.id)]));
            continue;
          }
          // The check hydration runs on a contract provider: every kind the handle feeds, sorted.
          const refused = kinds.map((kind) => checkKindValue(kind, shaped)).find((r) => !r.ok);
          if (refused !== undefined && !refused.ok) {
            lastError = refused.finding.message;
            attempts.push(trace(true, [{ ...refused.finding, nodeId: node.id }]));
            continue;
          }
          scripts[scriptRef] = script;
          data[handle] = out.data;
          ops.push({
            type: "remapProvider",
            handle,
            spec: { ...spec, reshaping: { engine: "QuickJS", scriptRef } },
          });
          attempts.push(trace(true, []));
          done = true;
        } catch (e) {
          lastError = `script crashed in the sandbox: ${e instanceof Error ? e.message : String(e)}`;
          attempts.push(trace(true, [err("genui:reshapeCrashed", lastError, node.id)]));
        }
      }
      if (!done)
        failures.push({
          handle,
          code: "repair-failed",
          message: `handle "${handle}": ${lastError.slice(0, 400)}`,
          nodeId: node.id,
        });
    }
    if (ops.length === 0)
      return this.failedRevision(
        decisionId,
        failures.map((f) => err(f.code, f.message, f.nodeId)),
        attempts
      );
    const op = this.wrap(input, ops);
    const proven = this.prove(input, op);
    if (blockingFindings(proven).length > 0)
      return this.failedRevision(decisionId, proven, attempts);
    const unrepaired = failures.map((f) => `"${f.handle}"`);
    return {
      ops: [op],
      findings: [
        ...failures.map((f) => ({
          ...err(f.code, f.message, f.nodeId),
          severity: "warn" as const,
        })),
        ...proven,
      ],
      report: this.report(decisionId, attempts),
      summary: `Repaired ${ops.length} of ${handles.length} drifted data mapping(s).${
        unrepaired.length > 0 ? ` Not repaired: ${unrepaired.join(", ")}.` : ""
      }`,
      fields: c.fields,
      data,
      scripts,
    };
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
