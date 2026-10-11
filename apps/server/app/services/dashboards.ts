import { localeContextFrom, messageOf, withMessage } from "@genui/i18n";
import type {
  CanonicalDataShape,
  ChatMessage,
  CheckpointInfo,
  FieldError,
  FormSpec,
  GenerateResponse,
  HydrateRequest,
  HydrationResponse,
  LayoutOp,
  PublicLayoutSchema,
  PublishResponse,
  RefineResponse,
  ShareAccess,
  ShareMode,
  WizardResponse,
  WizardStepView,
} from "@genui/shared";
import type { AccessLevel, Translate } from "@genui/shared";
import {
  DISPLAY_CONFIG_KEYS,
  hydrationErrorText,
  pruneFilterCatalogue,
  validateForm,
} from "@genui/shared";
import {
  type Experience,
  type Finding,
  type Operation,
  apply,
  findNode,
  rebuild,
  validateExperience,
  walk,
} from "@loom-ui/core";
import { type DriftRecord, executeProvider, remapOperation } from "@loom-ui/hydration";
import type { LoomApp } from "@loom/app";
import { unwrapTainted } from "@loom/classify";
import { contentAddress } from "@loom/plugin-content";
import { BoundedMap } from "../boundedMap";
import { appendChatMessage } from "../chat/surface";
import { shapeFor } from "../compose/catalogue";
import type { PrivateExecutionManifest } from "../compose/manifest";
import { resolveParams } from "../compose/manifest";
import { planFromCheckpoint } from "../compose/publicLayout";
import { deriveDefaultRange, resolveRange } from "../compose/timeRange";
import { WizardPlanSchema, parseWith } from "../compose/validate";
import { type WizardStep, collectWizardValues, wizardSpec } from "../compose/wizard";
import {
  SINGLE_STEP_ID,
  type WorkflowSpec,
  singleStepDashboardSpec,
  singleStepSpec,
} from "../compose/workflow";
import { effectRuntime } from "../config";
import { UserFacingError } from "../errors";
import { catalogFor } from "../experience/catalog";
import { blockingFindings, providerFor } from "../experience/convert";
import { boundNodeById, boundOf, manifestNodeOf, semanticNodes } from "../experience/providerView";
import { toLocalizedText } from "../experience/text";
import type { GenerateOutput } from "../flows/generate-dashboard/flow";
import type { RefineFlowOutput } from "../flows/refine-dashboard/flow";
import type { RemapOutput } from "../flows/remap-component/flow";
import type { RepairExperienceOutput } from "../flows/repair-experience/flow";
import type { RepairFlowOutput } from "../flows/repair-manifest/flow";
import type { RunWorkflowInput, RunWorkflowOutput } from "../flows/run-workflow/flow";
import { RunWorkflowFlow } from "../flows/run-workflow/flow";
import { trackExecution, untrackExecution } from "../http/progress";
import { waitForExecutionChange } from "../http/settle";
import { pushDashboardEvent, pushEvent } from "../http/sse";
import { GATE_SIGNAL } from "../human/effects";
import { FindingLog } from "../hydrate/findingLog";
import {
  type ServedDashboard,
  genuiArgumentHook,
  serveDashboard,
  toHydrationResponse,
} from "../hydrate/split";
import { createToolFacts } from "../hydrate/toolFacts";
import { transientHydrate } from "../hydrate/transient";
import { WIZARD_SYSTEM } from "../llm/prompts";
import { deterministicRefine, tryDeterministicRefine } from "../refine/deterministic";
import { getApplicationGuide } from "../store/applications";
import * as store from "../store/dashboards";
import { appDb, newId } from "../store/db";
import { recordGenerationOutcome } from "../store/generationOutcomes";
import { intentForDashboard } from "../store/legacyConversion";
import { addNotification } from "../store/notifications";
import { ensurePublishedLink, revokePublishedLink } from "../store/published-links";
import { createShare } from "../store/shares";
import { getUser } from "../store/users";
import { activeModelLabel, listToolInfo, llm, llmFallbackCount } from "../wiring";
import { discardEmptyDashboard } from "./discardDashboard";
import {
  type CheckpointExperience,
  LegacyProjectionBlocked,
  applyOperations,
  ensureExperience,
  experienceForCopy,
  experienceOf,
  experienceWire,
  layoutOpsToOperations,
  loadScriptSources,
  prunedFields,
  reviseFromArtifacts,
  writeCheckpoint,
} from "./experience";
import { forkOrGone } from "./forkGuard";
import { hydrateTarget, repairsOnLoad } from "./hydrateTarget";
import {
  GENERATED_LABEL,
  PRD_CHAT,
  REFINED_LABEL,
  REMAP_LABEL,
  REPAIR_CHAT,
  REPAIR_LABEL,
  UPDATED_REPLY,
} from "./viewerText";

export { UserFacingError };

// The orchestration seam between HTTP and the durable flows: start executions,
// persist checkpoints, run the drift-repair loop, fan out SSE events.

let app: LoomApp;
export function bindApp(a: LoomApp): void {
  app = a;
}

function notifyCheckpoint(
  _userId: string,
  dashboardId: string,
  ckpt: CheckpointInfo,
  editorLabel?: string
): void {
  // Reach every active surface OF THIS DASHBOARD so its state stays in sync: the owner's and
  // every share recipient's connections (web + tui), each at its own access — never another
  // user's. Clients filter by dashboardId and reload the layout (skipping a no-op when the head
  // already matches — e.g. their own edit). The stored label is neutral; the editor-only
  // detail (the generate prompt) goes to the owner and editors only.
  const viewer = { kind: "checkpoint_created" as const, dashboardId, checkpoint: ckpt };
  const editor =
    editorLabel === undefined ? viewer : { ...viewer, checkpoint: { ...ckpt, label: editorLabel } };
  pushDashboardEvent({ dashboardId, editor, viewer });
}

// ── The Experience path (slice 6.1): every writer dual-writes ────────────────
// A checkpoint IS a sealed Experience; its legacy `layout`/`manifest` columns are projected from
// it so the old web/TUI keep reading them. A legacy head is converted on its first write (the
// migration's own code, `ensureExperience`); a head the converter refuses keeps the pre-6.1
// legacy write path unchanged — no writer ever answers "not migrated" for it (pre-flight P16).

const newMeta = (ownerId: string): Experience["meta"] => ({
  author: ownerId,
  createdAt: new Date().toISOString(),
  sourceKind: "genui.dashboard",
});

/** The version's intent; for a head that stayed legacy, the one the migration would synthesize. */
async function intentOf(
  ce: CheckpointExperience | undefined,
  head: store.CheckpointRecord
): Promise<Experience["intent"]> {
  return ce?.experience.intent ?? intentForDashboard(appDb, head.dashboardId, head.layout.title);
}

/** The head, its Experience (converting a legacy head on the spot) and the dashboard's owner. */
async function headExperience(dashboardId: string): Promise<{
  head: store.CheckpointRecord;
  ce: CheckpointExperience | undefined;
  ownerId: string;
}> {
  const head = await store.getHead(dashboardId);
  const dash = await store.getDashboard(dashboardId);
  if (!head || !dash) throw new UserFacingError("dashboard not found", 404);
  return { head, ce: await ensureExperience(head), ownerId: dash.ownerId };
}

/**
 * A writer's new legacy artifacts (generate / refine / remap / variant) as the next checkpoint:
 * the next version of `base` (lineage), dual-written. When the artifacts do not convert, or the
 * Experience cannot be projected back faithfully, the artifacts are saved legacy-only — exactly
 * the pre-6.1 write — so a writer that has artifacts is never refused.
 */
async function saveArtifacts(input: {
  dashboardId: string;
  ownerId: string;
  base: CheckpointExperience | undefined;
  kind: CheckpointInfo["kind"];
  label: string;
  editorLabel?: string;
  layout: PublicLayoutSchema;
  manifest: PrivateExecutionManifest;
  intent: Experience["intent"];
  parentCheckpointId?: string;
  expectedHeadId?: string | null;
  advanceHead?: boolean;
}): Promise<{ info: CheckpointInfo; layout: PublicLayoutSchema }> {
  const where = {
    ...(input.parentCheckpointId !== undefined && { parentCheckpointId: input.parentCheckpointId }),
    ...(input.expectedHeadId !== undefined && { expectedHeadId: input.expectedHeadId }),
    ...(input.advanceHead !== undefined && { advanceHead: input.advanceHead }),
  };
  const next = reviseFromArtifacts(input.base, {
    dashboardId: input.dashboardId,
    ownerId: input.ownerId,
    layout: input.layout,
    manifest: input.manifest,
    intent: input.intent,
    meta: input.base?.experience.meta ?? newMeta(input.ownerId),
  });
  if (next.ok) {
    try {
      const w = await writeCheckpoint({
        dashboardId: input.dashboardId,
        ownerId: input.ownerId,
        kind: input.kind,
        label: input.label,
        ...(input.editorLabel !== undefined && { editorLabel: input.editorLabel }),
        experience: next.experience,
        fields: next.fields,
        scripts: next.scripts,
        ...where,
      });
      return { info: w.info, layout: w.layout };
    } catch (err) {
      if (!(err instanceof LegacyProjectionBlocked)) throw err;
    }
  } else {
    console.warn(
      `[experience] ${input.dashboardId}: ${input.kind} saved legacy-only: ${next.findings.map((f) => f.code).join(", ")}`
    );
  }
  const info = await store.saveCheckpoint({
    dashboardId: input.dashboardId,
    kind: input.kind,
    label: input.label,
    ...(input.editorLabel !== undefined && { editorLabel: input.editorLabel }),
    layout: input.layout,
    manifest: input.manifest,
    ...where,
  });
  return { info, layout: input.layout };
}

// ── Task-DAG seam (Phase 1–3) ────────────────────────────────────────────────
// Run a WorkflowSpec through the durable run-workflow flow. The outer
// orchestration entry for multi-step tasks (capability/agent/gate steps).
// /api/generate still calls generateDashboard directly, so this changes nothing
// observable yet — it is the seam the planner will drive.
//
// A run SETTLES to one of two outcomes: it completes, or it parks on a human
// gate awaiting a response (respondToGate resumes it). Capability steps also
// suspend (awaitChild) but are auto-resumed by the child supervisor, so those
// suspensions are transient and settleWorkflow keeps waiting through them.

export type WorkflowRunResult =
  | { status: "completed"; output: RunWorkflowOutput }
  | {
      status: "gate";
      executionId: string;
      gateId: string | undefined;
      question?: string;
      kind?: string;
      form?: FormSpec;
    };

/** The output of a single-capability spec's one step (see singleStepSpec). */
function stepOutput<T>(out: RunWorkflowOutput): T | undefined {
  return out.steps.find((s) => s.id === SINGLE_STEP_ID)?.output as T | undefined;
}

export async function runWorkflowSpec(
  spec: WorkflowSpec,
  context: Record<string, unknown>,
  executionId: string
): Promise<WorkflowRunResult> {
  const input: RunWorkflowInput = { spec, context };
  // K12.1 — carry the viewer as the execution's principal. An agent's tool calls
  // now dispatch through the APP's EffectRuntime (ADR 0087), so there is no
  // per-request registry to close the viewer over; the identity has to travel with
  // the execution. `agents/loop.ts` reads it to scope each MCP call (`__user`) and
  // REFUSES when it is absent, so this is load-bearing for RBAC rather than
  // decorative — an agent step on a principal-less execution fails closed.
  const actor = typeof context.userId === "string" ? context.userId : undefined;
  await app.runtime.start(RunWorkflowFlow as Parameters<LoomApp["runtime"]["start"]>[0], input, {
    executionId,
    ...(actor !== undefined && { principal: { actor } }),
  });
  return settleWorkflow(executionId, spec);
}

/** The form of the gate a run is currently parked on, recovered from the DURABLE
 * run state (the spec rides `_input`), so any gate response can be validated
 * server-side without the caller carrying the spec. Undefined when the parked
 * gate has no form (an approval gate) or the run isn't parked on a gate. Generic:
 * works for the ask gate, the wizard, and any future task that raises a form. */
async function parkedGateForm(executionId: string): Promise<FormSpec | undefined> {
  const state = await app.runtime.loadState(executionId);
  const gateId = state?.suspendedOn?.correlationKey;
  if (gateId === undefined || state?.suspendedOn?.on !== GATE_SIGNAL) return undefined;
  const input = state?.variables?._input as RunWorkflowInput | undefined;
  const gateStep = input?.spec?.steps.find((s) => s.id === gateId && s.kind === "gate");
  return gateStep?.inputs.form as FormSpec | undefined;
}

/** Deliver a human's response to a parked gate and settle the workflow again
 * (it runs until the next gate or completion). The suspension is durable, so
 * this works even after a server restart — the executionId addresses it. */
export async function respondToGate(
  executionId: string,
  payload: unknown,
  spec?: WorkflowSpec,
  /** Request locale for the validation messages; English when omitted. */
  t?: Translate
): Promise<WorkflowRunResult> {
  // Capture the gate we're resuming, so the settle loop waits PAST it rather than
  // returning the same (still-suspended, mid-resume) gate as if it were new.
  const before = await app.runtime.loadState(executionId);
  const resumedGateId = before?.suspendedOn?.correlationKey;
  // Server-authoritative backstop: NEVER resume a form gate with values that fail
  // its own validation, even if a caller skipped pre-validation (defense in depth
  // for direct API calls / future task gates). The run stays parked, resumable.
  const form = await parkedGateForm(executionId);
  if (form !== undefined && payload !== null && typeof payload === "object") {
    const errors = validateForm(form.fields, payload as Record<string, unknown>, t);
    if (errors.length > 0) {
      throw new UserFacingError(
        `invalid form input: ${errors.map((e) => `${e.field}: ${e.message}`).join("; ")}`,
        400
      );
    }
  }
  await app.runtime.resume(executionId, { eventType: GATE_SIGNAL, payload });
  return settleWorkflow(executionId, spec, { ignoreGateId: resumedGateId });
}

// ── "Ask the analyst" — a form-gated, agent-backed task ──────────────────────
// A question runs as a workflow [clarification FORM gate → data-analyst agent].
// The gate parks first, so the user fills a short form (timeframe + focus) that
// scopes the analysis before the tool-calling agent ever runs — an interactive
// form whose submission resumes the workflow, its values templated into the
// agent's prompt. Cancelling the form abandons the run.

export interface AskResult {
  status: "gate" | "answered" | "rejected" | "invalid";
  executionId?: string;
  question?: string;
  form?: FormSpec;
  answer?: string;
  errors?: FieldError[];
}

const ASK_FORM: FormSpec = {
  submitLabel: "Run analysis",
  fields: [
    {
      name: "timeframe",
      label: "Timeframe",
      kind: "select",
      options: ["last 7 days", "last 30 days", "last 90 days"],
      default: "last 30 days",
      required: true,
    },
    {
      name: "focus",
      label: "Anything specific to focus on? (optional)",
      kind: "text",
      placeholder: "e.g. EMEA region, a product category",
    },
  ],
};

function agentAnswer(out: RunWorkflowOutput): string {
  const step = out.steps.find((s) => s.id === "analyze");
  const o = step?.output as { content?: string } | undefined;
  return o?.content?.trim() || "The analyst didn't return an answer.";
}

function askSpec(question: string): WorkflowSpec {
  return {
    goal: question,
    steps: [
      {
        id: "clarify",
        kind: "gate",
        ref: undefined,
        inputs: {
          kind: "clarification",
          question: `A couple of details so I can answer "${question}":`,
          form: ASK_FORM,
        },
        dependsOn: [],
      },
      {
        id: "analyze",
        kind: "agent",
        ref: "data-analyst",
        // The form values (the gate's output) are templated into the prompt.
        inputs: {
          prompt: `${question}\n\nScope — timeframe: {{steps.clarify.output.timeframe}}. Focus: {{steps.clarify.output.focus}}.`,
        },
        dependsOn: ["clarify"],
      },
    ],
  };
}

/** Surface a parked gate as a durable chat message + return it. */
async function surfaceGate(
  dashboardId: string,
  executionId: string,
  result: Extract<WorkflowRunResult, { status: "gate" }>
): Promise<AskResult> {
  await appendChatMessage(dashboardId, {
    author: "system",
    kind: result.kind === "approval" ? "approval" : "clarification",
    text: result.question ?? "Please respond to continue.",
    gate: {
      executionId,
      gateId: result.gateId ?? "gate",
      ...(result.form && { form: result.form }),
    },
  });
  return {
    status: "gate",
    executionId,
    ...(result.question && { question: result.question }),
    ...(result.form && { form: result.form }),
  };
}

export async function askDashboard(
  dashboardId: string,
  userId: string,
  question: string
): Promise<AskResult> {
  const executionId = `ask-${dashboardId}-${newId("x")}`;
  // dashboardId rides the workflow context so the data-analyst turn can author its
  // A2UI answer panel onto this dashboard's agent surface (see agents/execute.ts).
  const result = await runWorkflowSpec(askSpec(question), { userId, dashboardId }, executionId);
  // The gate is first, so a fresh ask always parks here.
  if (result.status === "gate") return surfaceGate(dashboardId, executionId, result);
  const answer = agentAnswer(result.output);
  // The answer to the asker's own question: marked, so a viewer reads it as written.
  await appendChatMessage(dashboardId, { author: "agent", text: answer, analyst: true });
  return { status: "answered", answer };
}

/** Resolve a parked "ask" gate. Submit → resume with the form values so the
 * agent runs and post its answer; cancel → abandon the parked run. */
export async function respondAsk(
  dashboardId: string,
  executionId: string,
  payload: { cancel?: boolean; values?: Record<string, unknown> },
  /** Request locale for the validation messages; English when omitted. */
  t?: Translate
): Promise<AskResult> {
  const startedAt = Date.now(); // server time to answer this query (shown per message)
  if (payload.cancel === true) {
    await appendChatMessage(dashboardId, { author: "system", text: "Analysis cancelled." });
    return { status: "rejected" };
  }
  // Authoritative validation against the parked gate's form (recovered from the
  // durable run state). On failure, re-present the SAME form with per-field errors
  // — the run stays parked, so the user can correct and resubmit.
  const values = payload.values ?? {};
  const form = await parkedGateForm(executionId);
  if (form !== undefined) {
    const errors = validateForm(form.fields, values, t);
    if (errors.length > 0) return { status: "invalid", executionId, form, errors };
  }
  const result = await respondToGate(executionId, values);
  if (result.status === "gate") return surfaceGate(dashboardId, executionId, result);
  const answer = agentAnswer(result.output);
  await appendChatMessage(dashboardId, {
    author: "agent",
    text: answer,
    // The answer to the asker's own question: marked, so a viewer reads it as written.
    analyst: true,
    durationMs: Date.now() - startedAt,
  });
  return { status: "answered", answer };
}

/** Wait until the run reaches a terminal state or parks on a human gate. Sleeps
 * on the execution's own events (no busy-poll), so fast rerouted flows settle
 * immediately; a 2s fallback tick covers any missed event. Generous total by
 * default: an agent step runs a live multi-iteration model loop. */
async function settleWorkflow(
  executionId: string,
  spec: WorkflowSpec | undefined,
  { totalMs = 300_000, ignoreGateId }: { totalMs?: number; ignoreGateId?: string } = {}
): Promise<WorkflowRunResult> {
  const start = Date.now();
  for (;;) {
    // Register the wake BEFORE reading state, so a completion between the read
    // and the wait can't be missed.
    const wake = waitForExecutionChange(executionId, 2000);
    const s = await app.runtime.loadState(executionId);
    if (s) {
      if (s.status === "completed" || s.status === "failed" || s.status === "cancelled") {
        return { status: "completed", output: s.variables._output as RunWorkflowOutput };
      }
      // A gate suspension is the caller's to resolve; a CHILD_DONE suspension
      // (capability awaitChild) is transient — the supervisor resumes it, so we
      // wait through it. `ignoreGateId` is the gate we just resumed: keep waiting
      // through the stale mid-resume read until the run advances past it.
      if (
        s.status === "suspended" &&
        s.suspendedOn?.on === GATE_SIGNAL &&
        s.suspendedOn.correlationKey !== ignoreGateId
      ) {
        const gateId = s.suspendedOn.correlationKey;
        // The caller built the spec, so it knows the gate's question/kind.
        const gateStep = spec?.steps.find((st) => st.id === gateId && st.kind === "gate");
        return {
          status: "gate",
          executionId,
          gateId,
          ...(typeof gateStep?.inputs.question === "string" && {
            question: gateStep.inputs.question,
          }),
          ...(typeof gateStep?.inputs.kind === "string" && { kind: gateStep.inputs.kind }),
          ...(gateStep?.inputs.form !== undefined && { form: gateStep.inputs.form as FormSpec }),
        };
      }
    }
    if (Date.now() - start > totalMs) throw new UserFacingError("workflow did not settle in time");
    await wake;
  }
}

/** Stamp the default time-range window (derived from the manifest's time tokens)
 * onto a freshly composed layout, so the client can seed the picker. Other
 * checkpoint kinds preserve the existing layout.timeRange by spreading. */
function withDefaultRange(
  layout: PublicLayoutSchema,
  manifest: PrivateExecutionManifest
): PublicLayoutSchema {
  const timeRange = deriveDefaultRange(manifest.nodes);
  return timeRange ? { ...layout, timeRange } : layout;
}

export async function generateDashboard(
  userId: string,
  prompt: string,
  requestId: string,
  document?: string,
  /** When generating a page WITHIN a target application, its brand guide grounds
   * composition and the new dashboard is created already attached to it. */
  applicationId?: string,
  /** The viewer's locale: the response's Blueprint is compiled for it. */
  locale = "en"
): Promise<GenerateResponse & { data: Record<string, CanonicalDataShape> }> {
  const startedAt = Date.now(); // server time to answer this query (shown per message)
  const dashboardId = newId("dash");
  const tools = await listToolInfo();
  const brandGuide = applicationId ? await getApplicationGuide(applicationId) : undefined;
  const executionId = `gen-${dashboardId}`;
  // Snapshot the degradation counter so the recorded outcome can say whether the
  // MODEL answered or the canned offline plan did (see `llmFallbackCount`).
  const fallbacksBefore = llmFallbackCount();
  trackExecution(executionId, userId, requestId);
  try {
    // Generation now runs through the task-DAG spine: a single-step workflow
    // whose one capability step (build-dashboard) is the generate-dashboard
    // flow. Output is identical to invoking the flow directly (verified byte-
    // for-byte), and it puts /api/generate on the same orchestration path that
    // multi-step tasks, agents, and gates use.
    const spec = singleStepDashboardSpec({
      prompt,
      ...(document !== undefined && { document }),
      blueprintId: dashboardId,
      ...(brandGuide !== undefined && { brandGuide }),
    });
    const result = await runWorkflowSpec(
      spec,
      { userId, nowIso: new Date().toISOString(), tools },
      executionId
    );
    // A single-step dashboard spec never parks on a gate.
    if (result.status !== "completed") {
      throw new UserFacingError("dashboard generation did not complete");
    }
    const step = result.output.steps.find((s) => s.id === "build_dashboard");
    const out = step?.output as GenerateOutput | undefined;
    // Recorded BEFORE the failure check, so a generation that produced nothing
    // still lands in the baseline. Counting only the ones that worked would
    // make the failure rate structurally zero.
    if (out?.outcome !== undefined) {
      const ok = out.ok && out.experience !== undefined && out.fields !== undefined;
      await recordGenerationOutcome({
        id: executionId,
        userId,
        ...(ok && { dashboardId }),
        model: activeModelLabel(),
        degraded: llmFallbackCount() > fallbacksBefore,
        outcome: out.outcome,
      });
    }
    if (out === undefined || !out.ok || !out.experience || !out.fields) {
      throw new UserFacingError(out?.error ?? result.output.error ?? "generation failed");
    }
    await store.createDashboard({
      id: dashboardId,
      ownerId: userId,
      title: messageOf(out.fields.title),
      ...(applicationId !== undefined && { applicationId }),
    });
    let written: Awaited<ReturnType<typeof writeCheckpoint>>;
    try {
      written = await writeCheckpoint({
        dashboardId,
        ownerId: userId,
        kind: "generate",
        // The prompt is the owner's own words: the owner and editors read it, a viewer reads
        // "Generated dashboard" (user ruling).
        label: GENERATED_LABEL,
        editorLabel: prompt,
        experience: out.experience,
        fields: out.fields,
        scripts: new Map(Object.entries(out.scripts ?? {})),
        expectedHeadId: null, // freshly created dashboard — head is still null
      });
    } catch (err) {
      // Nothing was written for this dashboard: do not leave an empty row behind. The ORIGINAL
      // error is what the caller must see; a failed cleanup is logged, never surfaced.
      await discardEmptyDashboard(dashboardId, store.deleteDashboard);
      throw err;
    }
    const { info: ckpt, layout } = written;
    notifyCheckpoint(userId, dashboardId, ckpt, prompt);
    const created = await store.getHead(dashboardId);
    const wire = created ? await experienceWire(created, userId, locale) : undefined;
    // Seed the dashboard's cumulative token total with this generation's spend.
    const tokens = out.tokens ?? { input: 0, output: 0 };
    const totalTokens = await store.addTokenUsage(dashboardId, tokens);
    // Record the opening conversation on the durable A2UI chat surface.
    await appendChatMessage(dashboardId, {
      author: "user",
      ...(document ? { text: PRD_CHAT } : { text: GENERATED_LABEL, editorText: prompt }),
    });
    // The reply to an authoring turn can quote the prompt: editor-only (viewers read the
    // generic reply — user ruling).
    await appendChatMessage(dashboardId, {
      author: "agent",
      text: UPDATED_REPLY,
      editorText: out.summary ?? "Dashboard generated.",
      durationMs: Date.now() - startedAt,
    });
    return {
      dashboardId,
      layout,
      agentSummary: out.summary ?? "Dashboard generated.",
      data: out.data ?? {},
      tokens,
      totalTokens,
      ...wire,
    };
  } finally {
    untrackExecution(executionId);
  }
}

// ── Form-as-output ───────────────────────────────────────────────────────────
// A generated UI that IS an interactive form. `createReportFormDashboard` persists
// a dashboard whose single "form" view holds a form widget; the client renders it
// and, on submit, calls `submitForm`, which fills the values into the form's prompt
// template and runs generation → a brand-new dashboard the user navigates to.

/** Fill {{fieldName}} placeholders in a template with the submitted values. */
function resolveTemplate(template: string, values: Record<string, unknown>): string {
  return template
    .replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k: string) => String(values[k] ?? "").trim())
    .trim();
}

export async function submitForm(
  userId: string,
  promptTemplate: string,
  values: Record<string, unknown>,
  requestId: string
): Promise<GenerateResponse & { data: Record<string, CanonicalDataShape> }> {
  const prompt = resolveTemplate(promptTemplate, values) || "a sales & inventory overview";
  // Submitting a form is generation from structured inputs — reuse the spine.
  return generateDashboard(userId, prompt, requestId);
}

const REPORT_FORM_PROMPT =
  "Build an interactive FORM I can fill in to generate a custom sales & inventory report. " +
  "Use a single form view with a form component whose fields let me pick the focus metric, the timeframe, and the region.";

/** Create a dashboard whose content is an interactive report-builder form —
 * LLM-generated (a form-view plan), so it isn't limited to one fixed preset. */
export async function createReportFormDashboard(
  userId: string
): Promise<{ dashboardId: string; layout: PublicLayoutSchema }> {
  const res = await generateDashboard(userId, REPORT_FORM_PROMPT, newId("req"));
  return { dashboardId: res.dashboardId, layout: res.layout };
}

// ── Multi-step report wizard ─────────────────────────────────────────────────
// A guided, multi-step alternative to the one-shot report form: the user answers
// a short sequence of form steps (scope → segment → detail), each parking the
// durable workflow on a gate, and the assembled answers generate a dashboard.
// The wizard is a plain gate-chain WorkflowSpec (see compose/wizard.ts), so it
// rides the exact suspend/resume machinery as "ask the analyst" — the difference
// is that it runs before any dashboard exists and ends by generating one.

const REPORT_WIZARD: WizardStep[] = [
  {
    id: "scope",
    title: "What to measure",
    question: "Let's build your report. First, the headline focus:",
    form: {
      submitLabel: "Next",
      fields: [
        {
          name: "metric",
          label: "Primary metric",
          kind: "select",
          options: ["Revenue", "Units sold", "Profit margin", "Orders"],
          default: "Revenue",
          required: true,
        },
        {
          name: "timeframe",
          label: "Timeframe",
          kind: "select",
          options: ["last 7 days", "last 30 days", "last 90 days", "this quarter"],
          default: "last 30 days",
          required: true,
        },
      ],
    },
  },
  {
    id: "segment",
    title: "How to slice it",
    question: "Now, how should we segment the data?",
    form: {
      submitLabel: "Next",
      fields: [
        {
          name: "regions",
          label: "Regions (pick one or more)",
          kind: "multiselect",
          options: ["EMEA", "AMER", "APAC", "LATAM"],
          required: true,
        },
        {
          name: "breakdown",
          label: "Break down",
          kind: "select",
          options: ["none", "by product", "by category", "by channel"],
          default: "by product",
          required: true,
        },
      ],
    },
  },
  {
    id: "detail",
    title: "Finishing touches",
    question: "Last step — name it and add anything specific:",
    form: {
      submitLabel: "Generate report",
      fields: [
        {
          name: "reportTitle",
          label: "Report title",
          kind: "text",
          placeholder: "e.g. Q3 EMEA Revenue Review",
          required: true,
          maxLength: 60,
        },
        { name: "asOf", label: "As of date (optional)", kind: "date" },
        {
          name: "notes",
          label: "Anything else to include? (optional)",
          kind: "textarea",
          placeholder: "e.g. flag any product at risk of stockout",
          maxLength: 280,
        },
      ],
    },
  },
];

/** Assemble the wizard's collected answers into a natural-language report prompt
 * the generator can build a dashboard from. */
function reportWizardPrompt(v: Record<string, unknown>): string {
  const s = (k: string): string => {
    const val = v[k];
    return (Array.isArray(val) ? val.map(String).join(", ") : String(val ?? "")).trim();
  };
  const metric = s("metric") || "revenue";
  const timeframe = s("timeframe") || "last 30 days";
  const regions = s("regions") || "all regions";
  const breakdown = s("breakdown");
  const title = s("reportTitle");
  const asOf = s("asOf");
  const notes = s("notes");
  return [
    `Build a ${metric.toLowerCase()} report for ${regions} over the ${timeframe}.`,
    breakdown && breakdown.toLowerCase() !== "none" ? `Break it down ${breakdown}.` : "",
    asOf ? `As of ${asOf}.` : "",
    "Include a headline KPI, a trend over time, and a supporting table.",
    notes ? `Additional requirements: ${notes}.` : "",
    title ? `Title it "${title}".` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

// Each running wizard's steps + culminating prompt template, keyed by its
// durable executionId. A wizard's steps can be a fixed preset OR LLM-generated
// (they differ per session), so the gate→step-view lookup and the final prompt
// assembly read from here rather than a global. Ephemeral: entries are cleared
// on completion/cancel; a server restart mid-wizard abandons the in-flight run
// (the client is told to restart) — acceptable for a short interactive flow.
interface WizardSession {
  steps: WizardStep[];
  /** {{fieldName}} template that assembles the answers (LLM wizards); the preset
   * uses reportWizardPrompt instead. */
  promptTemplate?: string;
}
// Bounded: deleted on completion and on cancel, but a user who closes the tab
// mid-wizard does neither, so an abandoned session was retained for the life of the
// process. A wizard is interactive and short-lived, so a cap well above the plausible
// concurrent count evicts only sessions nobody is coming back to — and an evicted one
// degrades to exactly what an unknown executionId already returns.
const wizardSessions = new BoundedMap<string, WizardSession>(1_000);

/** Ensure step ids are unique (LLM plans may repeat them) — the id is a gate's
 * durable correlation key, so collisions would break the chain. */
function dedupeStepIds(steps: WizardStep[]): WizardStep[] {
  const seen = new Set<string>();
  return steps.map((s, i) => {
    let id = s.id;
    while (seen.has(id)) id = `${s.id}_${i}`;
    seen.add(id);
    return { ...s, id };
  });
}

/** Ask the LLM to author a wizard tailored to the user's request. Any failure
 * (offline miss, invalid JSON, schema violation) falls back to the preset. */
async function planWizard(prompt: string): Promise<WizardSession> {
  try {
    const res = await llm.complete({
      system: WIZARD_SYSTEM,
      messages: [{ role: "user", content: `USER REQUEST:\n${prompt}\n\nPlan the wizard now.` }],
      temperature: 0.3,
    });
    const parsed = parseWith(WizardPlanSchema, res.content);
    if (parsed.ok) {
      const steps = dedupeStepIds(
        parsed.value.steps.map((s) => ({
          id: s.id,
          ...(s.title !== undefined && { title: s.title }),
          ...(s.question !== undefined && { question: s.question }),
          form: s.form as FormSpec,
        }))
      );
      return { steps, promptTemplate: parsed.value.promptTemplate };
    }
  } catch {
    /* fall through to the preset */
  }
  return { steps: REPORT_WIZARD };
}

/** Build the client-facing view of a parked wizard gate from its session. */
function wizardStepView(executionId: string, gateId: string): WizardStepView | undefined {
  const steps = wizardSessions.get(executionId)?.steps;
  if (steps === undefined) return undefined;
  const idx = steps.findIndex((s) => s.id === gateId);
  if (idx === -1) return undefined;
  const step = steps[idx];
  return {
    executionId,
    stepId: step.id,
    ...(step.title !== undefined && { title: step.title }),
    ...(step.question !== undefined && { question: step.question }),
    form: step.form,
    step: idx + 1,
    totalSteps: steps.length,
  };
}

/** Turn a settled workflow result into a wizard response: the next step's form,
 * or — on completion — the dashboard generated from every collected answer. */
async function advanceWizard(
  userId: string,
  executionId: string,
  result: WorkflowRunResult
): Promise<WizardResponse> {
  if (result.status === "gate") {
    const view =
      result.gateId !== undefined ? wizardStepView(executionId, result.gateId) : undefined;
    if (view === undefined)
      throw new UserFacingError("wizard session expired — please restart the wizard");
    return { status: "step", view };
  }
  // Completed: assemble every step's answers into the generation prompt. An LLM
  // wizard fills its authored template; the preset uses reportWizardPrompt.
  const session = wizardSessions.get(executionId);
  const values = collectWizardValues(result.output.steps);
  const prompt = session?.promptTemplate
    ? resolveTemplate(session.promptTemplate, values)
    : reportWizardPrompt(values);
  wizardSessions.delete(executionId);
  const gen = await generateDashboard(
    userId,
    prompt || "a sales & inventory overview",
    newId("req")
  );
  return {
    status: "done",
    dashboardId: gen.dashboardId,
    layout: gen.layout,
    agentSummary: gen.agentSummary,
  };
}

/** Start the report wizard and park on its first form step. With a `prompt`, the
 * wizard is LLM-authored to fit the request; without one, it's the fixed preset. */
export async function startWizard(userId: string, prompt?: string): Promise<WizardResponse> {
  const executionId = `wiz-${newId("x")}`;
  const goal = prompt?.trim() || "Build a custom report";
  const session = prompt?.trim() ? await planWizard(prompt.trim()) : { steps: REPORT_WIZARD };
  wizardSessions.set(executionId, session);
  const result = await runWorkflowSpec(wizardSpec(goal, session.steps), { userId }, executionId);
  return advanceWizard(userId, executionId, result);
}

/** Advance the wizard: submit the current step's values to resume to the next
 * step (or generate the report if it was the last); cancel abandons the run.
 * Values are validated server-side against the parked step's form BEFORE the
 * gate is resumed — invalid input re-presents the same step with field errors
 * and never advances the durable run. */
export async function respondWizard(
  userId: string,
  executionId: string,
  payload: { cancel?: boolean; values?: Record<string, unknown> },
  /** Request locale for the validation messages; English when omitted. */
  t?: Translate
): Promise<WizardResponse> {
  if (payload.cancel === true) {
    wizardSessions.delete(executionId);
    return { status: "cancelled" };
  }
  const values = payload.values ?? {};
  // Authoritative validation against the currently-parked step (the server owns
  // the wizard spec, so it re-derives the gate's form from the correlation key).
  const state = await app.runtime.loadState(executionId);
  const gateId = state?.suspendedOn?.correlationKey;
  const view = gateId !== undefined ? wizardStepView(executionId, gateId) : undefined;
  if (view !== undefined) {
    const errors = validateForm(view.form.fields, values, t);
    if (errors.length > 0) return { status: "invalid", view, errors };
  }
  const result = await respondToGate(executionId, values);
  return advanceWizard(userId, executionId, result);
}

export async function refineDashboard(
  dashboardId: string,
  userId: string,
  instruction: string,
  requestId: string,
  /** A widget the user clicked as context — scopes the instruction to it. */
  targetComponentId?: string
): Promise<RefineResponse & { data: Record<string, CanonicalDataShape> }> {
  const startedAt = Date.now(); // server time to answer this query (shown per message)
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  // A page attached to an application refines on-brand: its guide grounds the change.
  const dash = await store.getDashboard(dashboardId);
  const brandGuide = dash?.applicationId
    ? await getApplicationGuide(dash.applicationId)
    : undefined;
  // The head's Experience (a legacy head is converted on the spot); undefined only for a head the
  // converter refuses, which keeps the pre-6.1 legacy path below until it converts.
  const ownerId = dash?.ownerId ?? userId;
  const ce = await ensureExperience(head);
  // The clicked widget is a NODE of the Experience (its label is the context shown in chat); only a
  // head that stayed legacy looks it up in the stored layout (deleted in 6.3 with that path).
  const targetNode =
    targetComponentId !== undefined && ce !== undefined
      ? findNode(ce.experience.root, targetComponentId)
      : undefined;
  const targetComponent =
    targetComponentId !== undefined && ce === undefined
      ? head.layout.components.find((c) => c.id === targetComponentId)
      : undefined;

  const contextTitle =
    targetNode !== undefined && targetNode.kind === "semantic"
      ? targetNode.label?.fallback
      : targetComponent?.title === undefined
        ? undefined
        : messageOf(targetComponent.title);
  // Chat is server-authoritative + broadcast to every surface (the acting tab
  // included). Post the user's message NOW — before the (possibly slow) LLM work
  // — so it echoes on all surfaces immediately; the agent's reply follows once
  // the refine resolves.
  await appendChatMessage(dashboardId, {
    author: "user",
    // The instruction reaches the owner and editors; a viewer reads "Refined dashboard".
    text: REFINED_LABEL,
    editorText: instruction,
    ...(contextTitle && { context: contextTitle }),
  });
  // The reply can quote the instruction: editor-only, like it (user ruling).
  const recordAgent = (agentText: string): Promise<ChatMessage> =>
    appendChatMessage(dashboardId, {
      author: "agent",
      text: UPDATED_REPLY,
      editorText: agentText,
      durationMs: Date.now() - startedAt,
    });

  // Fast path: mechanical tweaks (resize/move/remove/rename/priority) need NO LLM. Matched over
  // the head's Experience nodes and emitted as operations; a head that stayed legacy matches the
  // layout and emits layout ops, as before. A clicked widget resolves "this"/"it".
  const mechanical =
    ce !== undefined
      ? deterministicRefine(ce.experience, instruction, targetComponentId)
      : tryDeterministicRefine(head.layout, instruction, targetComponentId);
  if (mechanical) {
    const applied = await applyLayoutOps(
      dashboardId,
      userId,
      mechanical.ops,
      instruction,
      "prompt"
    );
    await recordAgent(mechanical.summary);
    // No LLM ran — this refine costs 0 tokens; report the unchanged running total.
    const tokens = { input: 0, output: 0 };
    return {
      layout: applied.layout,
      checkpointId: applied.checkpointId,
      agentSummary: mechanical.summary,
      data: {},
      dataUnchanged: true,
      tokens,
      totalTokens: await store.addTokenUsage(dashboardId, tokens),
    };
  }

  const tools = await listToolInfo();
  const executionId = `refine-${dashboardId}-${head.seq + 1}-${newId("x")}`;
  trackExecution(executionId, userId, requestId);
  try {
    if (ce === undefined)
      return await refineLegacyHead(
        { dashboardId, userId, ownerId, head, brandGuide, targetComponent, instruction },
        { tools, executionId, recordAgent }
      );
    // The Experience path: the revision is one decision on the head, folded to the next version.
    const spec = singleStepSpec(instruction, "refine-dashboard", {
      blueprintId: dashboardId,
      instruction,
      // The clicked widget scopes the revision to its node.
      ...(targetComponentId !== undefined && { scopeNodeIds: [targetComponentId] }),
      experience: ce.experience,
      fields: ce.fields,
      scripts: Object.fromEntries(await loadScriptSources(ce.experience)),
      nowIso: new Date().toISOString(),
      tools,
      ...(brandGuide !== undefined && { brandGuide }),
    });
    const result = await runWorkflowSpec(spec, { userId }, executionId);
    if (result.status !== "completed") throw new UserFacingError("refine did not complete");
    const out = stepOutput<RefineFlowOutput>(result.output);
    if (out === undefined || !out.ok || !out.experience || !out.fields) {
      throw new UserFacingError(out?.error ?? result.output.error ?? "refine failed");
    }
    const written = await writeCheckpoint({
      dashboardId,
      ownerId,
      kind: "prompt",
      // The instruction is the refiner's own words: editor-only (user ruling).
      label: REFINED_LABEL,
      editorLabel: instruction,
      experience: out.experience,
      fields: out.fields,
      scripts: new Map(Object.entries(out.scripts ?? {})),
      parentCheckpointId: head.id,
      expectedHeadId: head.id,
    });
    notifyCheckpoint(userId, dashboardId, written.info, instruction);
    // This refine's spend, from the planner's report (summed over every model call).
    const tokens = out.tokens ?? { input: 0, output: 0 };
    const totalTokens = await store.addTokenUsage(dashboardId, tokens);
    await recordAgent(out.summary ?? "Updated.");
    return {
      layout: written.layout,
      checkpointId: written.info.id,
      agentSummary: out.summary ?? "Updated.",
      data: out.data ?? {},
      tokens,
      totalTokens,
    };
  } finally {
    untrackExecution(executionId);
  }
}

/**
 * The pre-6.1 refine, verbatim, for a head the converter refuses (it stays legacy until it
 * converts, pre-flight P16): the refine model call and validation run in the legacy flow loop,
 * and the new artifacts are saved legacy-only. Deleted in 6.3 with the legacy flow loop.
 */
async function refineLegacyHead(
  a: {
    dashboardId: string;
    userId: string;
    ownerId: string;
    head: store.CheckpointRecord;
    brandGuide: string | undefined;
    targetComponent: PublicLayoutSchema["components"][number] | undefined;
    instruction: string;
  },
  run: {
    tools: Awaited<ReturnType<typeof listToolInfo>>;
    executionId: string;
    recordAgent: (text: string) => Promise<ChatMessage>;
  }
): Promise<RefineResponse & { data: Record<string, CanonicalDataShape> }> {
  const { dashboardId, userId, ownerId, head, brandGuide, targetComponent, instruction } = a;
  // Scope the instruction to the clicked widget for the LLM.
  const scopedInstruction = targetComponent
    ? `The user selected the "${targetComponent.title ?? targetComponent.id}" widget (component id: ${targetComponent.id}) as the subject. Apply this to that widget: ${instruction}`
    : instruction;
  const spec = singleStepSpec(scopedInstruction, "refine-dashboard", {
    blueprintId: dashboardId,
    title: head.layout.title,
    instruction: scopedInstruction,
    currentPlanJson: JSON.stringify(planFromCheckpoint(head)),
    nowIso: new Date().toISOString(),
    tools: run.tools,
    ...(brandGuide !== undefined && { brandGuide }),
  });
  const result = await runWorkflowSpec(spec, { userId }, run.executionId);
  if (result.status !== "completed") throw new UserFacingError("refine did not complete");
  const out = stepOutput<RefineFlowOutput>(result.output);
  if (out === undefined || !out.ok || !out.layout || !out.manifest) {
    throw new UserFacingError(out?.error ?? result.output.error ?? "refine failed");
  }
  // Re-derive the default window (a refine may have changed the widgets' spans).
  const refined = withDefaultRange(out.layout, out.manifest);
  const { info: ckpt, layout } = await saveArtifacts({
    dashboardId,
    ownerId,
    base: undefined,
    kind: "prompt",
    // The instruction is the refiner's own words: editor-only (user ruling).
    label: REFINED_LABEL,
    editorLabel: instruction,
    layout: refined,
    manifest: out.manifest,
    intent: await intentOf(undefined, head),
    parentCheckpointId: head.id,
    expectedHeadId: head.id,
  });
  notifyCheckpoint(userId, dashboardId, ckpt, instruction);
  const tokens = out.tokens ?? { input: 0, output: 0 };
  const totalTokens = await store.addTokenUsage(dashboardId, tokens);
  await run.recordAgent(out.summary ?? "Updated.");
  return {
    layout,
    checkpointId: ckpt.id,
    agentSummary: out.summary ?? "Updated.",
    data: out.data ?? {},
    tokens,
    totalTokens,
  };
}

// ── Hydration + the drift-repair loop ────────────────────────────────────────

/** Bound a control-panel filter payload before it reaches tool args: cap the key
 * count, keep only \w+ keys, and coerce values to a bounded string / string[].
 * resolveParams then applies each only to nodes that DECLARE that param, so this
 * never injects an unexpected argument into a tool. */
function sanitizeParamOverrides(
  params: HydrateRequest["params"]
): Record<string, unknown> | undefined {
  if (params === undefined || typeof params !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params).slice(0, 24)) {
    if (!/^\w+$/.test(key) || key === "__user") continue;
    if (typeof value === "string") out[key] = value.slice(0, 200);
    // A captured filter can be a number or a boolean dimension; those go to the
    // tool as themselves, since its input schema types them that way. Non-finite
    // numbers are dropped — JSON carries no NaN, and a tool shouldn't see one.
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "number") {
      if (Number.isFinite(value)) out[key] = value;
    } else if (Array.isArray(value))
      out[key] = value
        .filter((v) => typeof v === "string")
        .slice(0, 50)
        .map((v) => v.slice(0, 200));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** In-flight head repairs, by `${dashboardId}\0${headCheckpointId}` (single flight). */
const repairFlights = new Map<
  string,
  Promise<{ experience: Experience; handles: Set<string> } | undefined>
>();

/**
 * Repair a drifting head once: author the fix (the model flow for output drift), fold it into a
 * `repair` checkpoint on the head, announce it. The repaired Experience and handles, or
 * undefined when nothing was written (no fix, a concurrent writer moved the head — 409 — or the
 * projection refused it — 422).
 */
async function repairHead(
  ce: CheckpointExperience,
  served: Awaited<ReturnType<typeof serveDashboard>>,
  checkpoint: store.CheckpointRecord,
  ownerId: string,
  dashboardOwner: string | undefined
): Promise<{ experience: Experience; handles: Set<string> } | undefined> {
  const {
    ops,
    scripts: repairScripts,
    experience: composed,
  } = await repairOperations(ce, served, ownerId, checkpoint.dashboardId);
  // The flow's own sealed result when the model ran (the address EXPERIENCE_COMPOSED recorded);
  // otherwise the mechanical re-pins folded here.
  const applied =
    composed !== undefined
      ? ({ ok: true, experience: composed } as const)
      : ops.length > 0
        ? applyProviderOps(ce.experience, ops)
        : undefined;
  if (!applied?.ok) return undefined;
  let ckpt: CheckpointInfo;
  try {
    ckpt = (
      await writeCheckpoint({
        dashboardId: checkpoint.dashboardId,
        ownerId,
        kind: "repair",
        label: REPAIR_LABEL,
        experience: applied.experience,
        fields: ce.fields,
        scripts: repairScripts,
        parentCheckpointId: checkpoint.id,
        expectedHeadId: checkpoint.id, // only heal the live head; skip if it moved
      })
    ).info;
  } catch (err) {
    // A concurrent writer moved the head (409), or the repaired artifact has no faithful legacy
    // projection (422): serve what we have, persist nothing.
    if (err instanceof UserFacingError && (err.status === 409 || err.status === 422))
      return undefined;
    throw err;
  }
  await announceRepair(checkpoint.dashboardId, dashboardOwner, ckpt);
  return { experience: applied.experience, handles: new Set(ops.map((o) => o.handle)) };
}

/**
 * Widget-scoped overrides, keyed by component id. Same sanitizing as the
 * dashboard-level map — these arrive from the same untrusted place — and capped
 * at the number of components a request can even ask for.
 */
function sanitizeComponentParams(
  requests: HydrateRequest["requests"]
): Record<string, Record<string, unknown>> | undefined {
  const out: Record<string, Record<string, unknown>> = {};
  for (const request of requests) {
    const own = sanitizeParamOverrides(request.params);
    if (own !== undefined) out[request.componentId] = own;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function hydrate(
  req: HydrateRequest,
  viewerId: string,
  /** The viewer's locale: tools that declared a locale context receive it (`__locale`, …). */
  locale: string | undefined,
  /** The caller's RESOLVED access to the dashboard — the only input to "may this load repair"
   * (`repairsOnLoad`, Decision 12). Omitted = a viewer: report-and-proceed, nothing written. */
  access: AccessLevel = "none",
  /** Internal: a follower re-running once against the leader's repaired head. */
  followUp = false,
  /** The checkpoint a SNAPSHOT link froze (the request's resolved access): the only target. */
  frozenCheckpointId?: string
): Promise<HydrationResponse> {
  const { checkpoint, dashboardOwner, isHead } = await hydrateTarget(req, frozenCheckpointId);
  const repairs = repairsOnLoad(access, isHead);

  // Reads never convert: a legacy row is served by the legacy path until a writer converts it.
  const ce = await experienceOf(checkpoint);
  if (ce === undefined) return legacyHydrate(req, viewerId, checkpoint, dashboardOwner, repairs);

  // Only the head, loaded by the owner or an editor, repairs; every other load (any review or
  // snapshot share, a public page, a historical preview) proceeds past drift and writes nothing.
  const readOnly = !repairs;
  const ownerId = dashboardOwner ?? viewerId;
  const same = {
    ownerId,
    viewerId,
    ...(locale !== undefined && locale !== "" && { locale: localeContextFrom(locale) }),
    readOnly,
    invoker: requireEffectRuntime(),
    now: new Date(),
    ...(await readToolFacts()),
    onFinding: (handle: string, f: Finding) =>
      hydrateFindings.report(checkpoint.dashboardId, handle, f),
  };
  const served = await serveDashboard({ ...same, experience: ce.experience, body: req });
  const repaired = new Set<string>();
  // A reshaping that failed on the tool's OUTPUT arrives as a drift record too (loom-ui G11), with
  // its raw sample; a failure no output caused (a wall-clock limit, a missing script) is not one.
  if (!readOnly && served.drifts.length > 0) {
    // Single flight per (dashboard, head): concurrent loads of the same drifting head share ONE
    // repair (one model spend, one repair checkpoint); a follower waits for the leader's
    // outcome and is served the repaired handles too, instead of paying again and losing 409.
    const key = `${checkpoint.dashboardId}\u0000${checkpoint.id}`;
    let flight = repairFlights.get(key);
    const leader = flight === undefined;
    if (flight === undefined) {
      flight = repairHead(ce, served, checkpoint, ownerId, dashboardOwner);
      repairFlights.set(key, flight);
      const settled = flight;
      void settled
        .catch(() => undefined)
        .finally(() => {
          if (repairFlights.get(key) === settled) repairFlights.delete(key);
        });
    }
    const outcome = await flight;
    // A follower whose OWN drifted handles the leader did not cover (split per-widget loads ask
    // for different handles) re-runs once against the repaired head: its handles get their own
    // repair (a new flight on the new head) instead of being left broken.
    const mine = new Set(served.drifts.map((d) => d.handle));
    const covered = outcome?.handles ?? new Set<string>();
    if (!leader && outcome !== undefined && !followUp && [...mine].some((h) => !covered.has(h)))
      return hydrate(req, viewerId, locale, access, true, frozenCheckpointId);
    if (outcome !== undefined) {
      // Serve the repaired handles again, against the NEW artifact.
      const again = req.requests.filter((r) => outcome.handles.has(r.opaqueHandle));
      const reserved = await serveDashboard({
        ...same,
        experience: outcome.experience,
        body: { ...req, requests: again },
      });
      const byHandle = new Map(again.map((r, i) => [r.opaqueHandle, reserved.results[i]]));
      req.requests.forEach((r, i) => {
        const fresh = byHandle.get(r.opaqueHandle);
        if (fresh === undefined) return;
        served.results[i] = fresh;
        if (fresh.state === "ready") repaired.add(r.opaqueHandle);
      });
    }
  }
  return toHydrationResponse(req, served, repaired);
}

// ── Hydration on the Experience path: runtime, tool context, repair ─────────

/** Hydration findings in the server log: one line per (dashboard, handle, code) per 5 min. */
const hydrateFindings = new FindingLog();

function requireEffectRuntime(): NonNullable<typeof effectRuntime> {
  if (effectRuntime === undefined) throw new Error("effect runtime not initialized");
  return effectRuntime;
}

/**
 * Per-tool facts read from the registered tools' input schemas, memoised for 5 s: the locale-context
 * needs, and the loom-ui U9b content-reference table (`x-content-ref` markers) hydration's required
 * `contentRefArgs` is built from. Both come from one listing so they never disagree.
 */
const readToolFacts = createToolFacts(listToolInfo);

type RemapProviderOp = Extract<Operation, { type: "remapProvider" }>;

/** Fold the repair's `remapProvider` ops with core's `apply` (not widget actions: a widget may not re-pin). */
function applyProviderOps(
  exp: Experience,
  ops: readonly RemapProviderOp[]
): { ok: true; experience: Experience } | { ok: false; finding: Finding } {
  let cur = exp;
  for (const op of ops) {
    const r = apply(cur, op);
    if (!r.ok) return r;
    cur = r.value;
  }
  return { ok: true, experience: cur };
}

/** An output-size ceiling is a limit, not drift: re-authoring the same correct script cannot fix it. */
const isOutputCeiling = (d: DriftRecord): boolean => d.reshapeFailureKind === "limit-output";

/**
 * The head's repair. Input drift (a tool's schema pin moved) is a mechanical re-pin
 * (`remapOperation`, no model). Output drift — a reshaped value that no longer satisfies its
 * widget's contract, or a reshaping that failed on the tool's output (loom-ui G11), each carrying
 * the raw sample the load captured — is re-authored through the durable `repair-experience`
 * flow: ONE decision around `reviseForDrift` over GenuiPlanner, whose revision folds (with the
 * re-pins) onto the head as ONE new version. Handles whose repair fails are left as they are
 * (the load's error stands).
 *
 * `ops` are the provider operations (the re-pins, then the repair's materialized
 * `remapProvider`s), `scripts` the ones the repair introduced; `experience` is the flow's own
 * sealed result — the version whose address EXPERIENCE_COMPOSED recorded — when the model ran.
 */
async function repairOperations(
  ce: CheckpointExperience,
  served: ServedDashboard,
  ownerId: string,
  dashboardId: string
): Promise<{
  ops: RemapProviderOp[];
  scripts: Map<string, string>;
  tools: string[];
  experience?: Experience;
}> {
  const exp = ce.experience;
  const pins: RemapProviderOp[] = [];
  const drift: DriftRecord[] = [];
  const tools = new Set<string>();
  const done = new Set<string>();
  const specOf = (handle: string) =>
    Object.hasOwn(exp.providers, handle) ? exp.providers[handle] : undefined;
  const toolOf = (handle: string) => specOf(handle)?.executionGraph.at(-1)?.toolName ?? handle;

  for (const report of served.drifts) {
    if (done.has(report.handle)) continue;
    const input = report.drift.filter((d) => d.kind === "input");
    const output = report.drift.filter((d) => d.kind === "output" && !isOutputCeiling(d));
    if (input.length > 0) {
      const r = remapOperation(report.spec, input);
      if (r.ok && r.op.type === "remapProvider") {
        pins.push(r.op);
        tools.add(toolOf(report.handle));
        done.add(report.handle);
      }
    } else if (output.length > 0) {
      done.add(report.handle);
      drift.push(...output);
    }
  }
  if (drift.length === 0) return { ops: pins, scripts: new Map(), tools: [...tools] };

  const result = await runWorkflowSpec(
    singleStepSpec("repair drifted data mappings", "repair-experience", {
      blueprintId: dashboardId,
      experience: exp,
      fields: ce.fields,
      scripts: Object.fromEntries(await loadScriptSources(exp)),
      drift,
      pins,
      tools: await listToolInfo(),
      nowIso: new Date().toISOString(),
    }),
    { userId: ownerId },
    `rep-${newId("x")}`
  );
  const repair =
    result.status === "completed" ? stepOutput<RepairExperienceOutput>(result.output) : undefined;
  if (repair?.unrepaired?.length)
    console.warn(`[repair] ${dashboardId}: left as they were: ${repair.unrepaired.join("; ")}`);
  // Nothing was authored: the re-pins (if any) still stand on their own.
  if (repair?.ok !== true || repair.experience === undefined)
    return { ops: pins, scripts: new Map(), tools: [...tools] };
  for (const o of repair.ops ?? []) tools.add(toolOf(o.handle));
  return {
    ops: [...pins, ...(repair.ops ?? [])],
    scripts: new Map(Object.entries(repair.scripts ?? {})),
    tools: [...tools],
    experience: repair.experience,
  };
}

/** Every bound semantic node: its handle and widget type (the repair's contract). */
function bindersOf(exp: Experience): { handle: string; type: string }[] {
  const out: { handle: string; type: string }[] = [];
  walk(exp.root, (n) => {
    if (n.kind === "semantic" && n.binding !== undefined)
      out.push({ handle: n.binding.handle, type: n.type });
  });
  return out;
}

/** Tell the owner (notification + every surface + the durable chat) that the head was repaired. */
async function announceRepair(
  dashboardId: string,
  dashboardOwner: string | undefined,
  ckpt: CheckpointInfo
): Promise<void> {
  // No tool names (user ruling): the notification, the checkpoint and the chat say THAT a mapping
  // was repaired; which provider it was is the developer view's. The notification is the owner's
  // alone — never a broadcast when the owner is unknown.
  if (dashboardOwner !== undefined) {
    const notification = await addNotification({
      userId: dashboardOwner,
      type: "drift_repaired",
      payload: { dashboardId, checkpointId: ckpt.id },
    });
    pushEvent(dashboardOwner, { kind: "notification", notification });
  }
  notifyCheckpoint(dashboardOwner ?? "", dashboardId, ckpt);
  // Persist the repair note on the durable chat surface so it survives reload.
  await appendChatMessage(dashboardId, {
    author: "system",
    kind: "drift_repaired",
    text: REPAIR_CHAT,
  });
}

/** Legacy (pre-6.1) hydrate errors as public finding codes (the Experience path's vocabulary). */
const LEGACY_AWAITING_REPAIR = "awaiting-repair";
const LEGACY_REPAIR_FAILED = "repair-failed";
function legacyErrorCode(error: string | undefined): string {
  if (error === LEGACY_AWAITING_REPAIR) return "output-contract-drift";
  if (error === LEGACY_REPAIR_FAILED) return "reshape-failed";
  return "load-failed"; // a tool failure or anything else: its text (and payload) stays here
}

/** The pre-6.1 hydrate, verbatim: a legacy row (`version_hash IS NULL`) is served from its manifest. */
async function legacyHydrate(
  req: HydrateRequest,
  viewerId: string,
  checkpoint: store.CheckpointRecord,
  dashboardOwner: string | undefined,
  /** `repairsOnLoad(access, isHead)`: persist a repair only for the owner/an editor on the head. */
  persistRepair: boolean
): Promise<HydrationResponse> {
  const wanted = new Set(req.requests.map((r) => r.opaqueHandle));
  const nodes = checkpoint.manifest.nodes.filter((n) => wanted.has(n.outputHandle));

  // Transient (non-durable) read: no event-log writes. Drift-repair below stays
  // a durable run — the determinism boundary is crossed only when we persist.
  const now = new Date();
  const range = resolveRange(req.timeRange, now); // picker override (undefined ⇒ baked tokens)
  const paramOverrides = sanitizeParamOverrides(req.params); // control-panel filters
  const componentParamOverrides = sanitizeComponentParams(req.requests); // per-widget filters
  const out = await transientHydrate(
    {
      userId: viewerId,
      nowIso: now.toISOString(),
      nodes,
      ...(paramOverrides !== undefined && { paramOverrides }),
      ...(componentParamOverrides !== undefined && { componentParamOverrides }),
    },
    range
  );

  const results = new Map(out.results.map((r) => [r.handle, r]));
  let manifest = checkpoint.manifest;
  let repaired = false;
  const repairedHandles = new Set<string>();

  // INPUT-schema drift: accept the observed pin (args still valid).
  for (const drift of out.inputDrift) {
    manifest = {
      nodes: manifest.nodes.map((n) =>
        n.id === drift.nodeId ? { ...n, expectedSchemaHash: drift.observedHash } : n
      ),
    };
    repaired = true;
  }

  // OUTPUT drift: awaken the repair agent per broken node — only for a load that may repair
  // (`repairsOnLoad`: the owner or an editor on the head). A viewer's load never runs the model
  // repair flow (spend it could trigger repeatedly, for a result it may not persist): it reports
  // and proceeds — each drifted widget answers ERROR, waiting for a repair. Run the (LLM) repair
  // flows concurrently — N broken nodes were previously N serial round-trips — then apply their
  // results deterministically below.
  if (!persistRepair) {
    for (const drift of out.reshapeDrift) {
      const node = manifest.nodes.find((n) => n.id === drift.nodeId);
      if (node)
        results.set(node.outputHandle, {
          nodeId: drift.nodeId,
          handle: node.outputHandle,
          status: "ERROR",
          error: LEGACY_AWAITING_REPAIR,
        });
    }
  }
  const repairs = await Promise.all(
    (persistRepair ? out.reshapeDrift : []).map(async (drift) => {
      const component = checkpoint.layout.components.find((c) => c.id === drift.nodeId);
      // Each repair is its own single-step workflow execution (unique id), so the
      // per-node repairs still run concurrently — the one-child-per-suspend limit
      // is within a single run-workflow execution, not across them.
      const spec = singleStepSpec(`repair ${drift.tool}`, "repair-manifest", {
        tool: drift.tool,
        componentType: component?.type ?? "data_table",
        oldScript: drift.oldScript,
        rawSample: drift.rawSample,
        nowIso: new Date().toISOString(),
        // Resolve the widget's contract against the OWNER's catalogue so a drifted
        // user component repairs against its real shape, not "unknown".
        ...(dashboardOwner !== undefined && { ownerId: dashboardOwner }),
      });
      const result = await runWorkflowSpec(spec, {}, `rep-${newId("x")}`);
      const repair =
        result.status === "completed"
          ? (stepOutput<RepairFlowOutput>(result.output) ?? {
              ok: false,
              error: "repair did not complete",
            })
          : { ok: false, error: "repair did not complete" };
      return { drift, repair };
    })
  );
  for (const { drift, repair } of repairs) {
    const node = manifest.nodes.find((n) => n.id === drift.nodeId);
    if (repair.ok && repair.reshapeScript !== undefined && node) {
      manifest = {
        nodes: manifest.nodes.map((n) =>
          n.id === drift.nodeId ? { ...n, reshape: { script: repair.reshapeScript as string } } : n
        ),
      };
      repaired = true;
      repairedHandles.add(node.outputHandle);
      results.set(node.outputHandle, {
        nodeId: drift.nodeId,
        handle: node.outputHandle,
        status: "SUCCESS",
        data: repair.shaped as CanonicalDataShape,
      });
    } else if (node) {
      results.set(node.outputHandle, {
        nodeId: drift.nodeId,
        handle: node.outputHandle,
        status: "ERROR",
        error: LEGACY_REPAIR_FAILED,
      });
    }
  }

  const buildHydrationResponse = (): HydrationResponse => ({
    batchId: req.batchId,
    results: req.requests.map((r) => {
      const res = results.get(r.opaqueHandle);
      if (!res) {
        return {
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "ERROR" as const,
          errorCode: "unknown-handle",
          error: hydrationErrorText("unknown-handle"),
        };
      }
      if (res.status !== "SUCCESS") {
        // The same public vocabulary as the Experience path: a code the clients render through
        // their catalogue, and genUI's neutral text — never a tool's error or its payload.
        const errorCode = legacyErrorCode(res.error);
        return {
          componentId: r.componentId,
          opaqueHandle: r.opaqueHandle,
          status: "ERROR" as const,
          errorCode,
          error: hydrationErrorText(errorCode),
        };
      }
      return {
        componentId: r.componentId,
        opaqueHandle: r.opaqueHandle,
        status: repairedHandles.has(r.opaqueHandle) ? ("REPAIRED" as const) : ("SUCCESS" as const),
        ...(res.data !== undefined && { data: res.data }),
      };
    }),
  });

  // Persist repairs as a checkpoint on the OWNER's dashboard + notify — only when the owner or
  // an editor loaded the head (Decision 12): a viewer's load, a public page and a historical
  // preview never write.
  if (repaired && persistRepair) {
    let ckpt: CheckpointInfo;
    try {
      ckpt = await store.saveCheckpoint({
        dashboardId: checkpoint.dashboardId,
        kind: "repair",
        label: REPAIR_LABEL,
        layout: checkpoint.layout,
        manifest,
        parentCheckpointId: checkpoint.id,
        expectedHeadId: checkpoint.id, // only heal the live head; skip if it moved
      });
    } catch (err) {
      // A concurrent viewer already advanced the head (e.g. another repair, or a
      // refine). The repaired data is still returned below; we just don't persist
      // a duplicate checkpoint or double-notify.
      if (err instanceof UserFacingError && err.status === 409) {
        return buildHydrationResponse();
      }
      throw err;
    }
    await announceRepair(checkpoint.dashboardId, dashboardOwner, ckpt);
  }

  return buildHydrationResponse();
}

/** Hydrate every handle of a checkpoint as `userId` (snapshot shares). */
export async function hydrateAll(
  checkpoint: store.CheckpointRecord,
  userId: string
): Promise<Record<string, CanonicalDataShape>> {
  const ce = await experienceOf(checkpoint);
  if (ce !== undefined) {
    const handles = Object.keys(ce.experience.providers).sort();
    const owner = (await store.getDashboard(checkpoint.dashboardId))?.ownerId ?? userId;
    const served = await serveDashboard({
      experience: ce.experience,
      ownerId: owner,
      viewerId: userId,
      readOnly: true,
      invoker: requireEffectRuntime(),
      now: new Date(),
      ...(await readToolFacts()),
      body: {
        requests: handles.map((h) => ({ componentId: h, opaqueHandle: h, priority: "P1" })),
      },
    });
    const data: Record<string, CanonicalDataShape> = {};
    handles.forEach((h, i) => {
      const r = served.results[i];
      if (r?.state === "ready") data[h] = r.value as CanonicalDataShape;
    });
    return data;
  }
  const out = await transientHydrate({
    userId,
    nowIso: new Date().toISOString(),
    nodes: checkpoint.manifest.nodes,
  });
  const data: Record<string, CanonicalDataShape> = {};
  for (const r of out.results) {
    if (r.status === "SUCCESS" && r.data !== undefined) data[r.handle] = r.data;
  }
  return data;
}

// ── Visual edits (LLM-free) ──────────────────────────────────────────────────

/** Pure: apply layout ops to a layout + manifest (shared by visual edits and
 * the deterministic refine path). */
export function applyOpsToArtifacts(
  layout: PublicLayoutSchema,
  manifest: PrivateExecutionManifest,
  ops: LayoutOp[]
): { layout: PublicLayoutSchema; manifest: PrivateExecutionManifest } {
  let components = [...layout.components];
  let nodes = [...manifest.nodes];
  for (const op of ops) {
    if (op.op === "remove") {
      const victim = components.find((c) => c.id === op.componentId);
      components = components.filter((c) => c.id !== op.componentId);
      const stillNeeded = nodes.some(
        (n) => n.componentId !== op.componentId && n.dependsOn.includes(op.componentId)
      );
      if (!stillNeeded && victim) nodes = nodes.filter((n) => n.componentId !== op.componentId);
      continue;
    }
    components = components.map((c) => {
      if (c.id !== op.componentId) return c;
      if (op.op === "move") return { ...c, position: { ...c.position, x: op.x, y: op.y } };
      if (op.op === "resize") return { ...c, position: { x: op.x, y: op.y, w: op.w, h: op.h } };
      return {
        ...c,
        config: { ...c.config, ...op.config },
        // Retitling replaces the WORDS, not the message's identity: a message
        // that had a key keeps it, so an existing translation is marked stale
        // rather than orphaned (PRD §35 — a source-message edit is a new
        // translation work item for the SAME key).
        ...(op.title !== undefined && {
          title: c.title === undefined ? op.title : withMessage(c.title, op.title),
        }),
        ...(op.priority !== undefined && { priority: op.priority }),
      };
    });
    if (op.op === "configure" && op.priority !== undefined) {
      nodes = nodes.map((n) =>
        n.componentId === op.componentId ? { ...n, priority: op.priority as typeof n.priority } : n
      );
    }
  }
  // A removed widget narrows the filter surface with it; re-index rather than
  // leave the catalogue advertising a dimension nothing on the page accepts.
  const filters = pruneFilterCatalogue(
    layout.filters,
    components.map((c) => c.id)
  );
  return {
    layout: { ...layout, components, ...(filters === undefined ? {} : { filters }) },
    manifest: { nodes },
  };
}

/** An edit's ops: the old web's (and the deterministic refine's) `LayoutOp`s, or loom-ui operations. */
export type EditOp = LayoutOp | Operation;
const isLayoutOp = (o: EditOp): o is LayoutOp => "op" in o;

/**
 * A visual edit as operations on the head's Experience: legacy `LayoutOp`s are mapped
 * (`layoutOpsToOperations`), loom-ui operations pass through, and each is admitted as a widget
 * may (`applyOperations`) — a refused op is the client's 400, and nothing is written. A head the
 * converter refuses keeps the legacy path for `LayoutOp`s; loom-ui operations — sent only by the
 * new web, which ships once no legacy row is left (Part E's gate) — answer 409 `not-migrated`
 * there, reachable only if that gate is broken.
 */
export async function applyLayoutOps(
  dashboardId: string,
  userId: string,
  ops: EditOp[],
  label: string,
  kind: "visual" | "prompt" = "visual",
  /** The viewer's locale: the response's Blueprint is compiled for it. */
  locale = "en"
): Promise<
  { layout: PublicLayoutSchema; checkpointId: string } & Partial<
    NonNullable<Awaited<ReturnType<typeof experienceWire>>>
  >
> {
  const { head, ce, ownerId } = await headExperience(dashboardId);
  if (ce === undefined) {
    if (!ops.every(isLayoutOp)) throw new UserFacingError("not-migrated", 409);
    return applyLayoutOpsLegacy(dashboardId, userId, head, ops, label, kind);
  }
  // Only the DISPLAY keys of a loom-ui `setProps` patch (hide/show a table column or chart series)
  // are validated here, by the `/edit` rule (each a string[]): the admission rules for a widget's
  // own props do not cover what a display projection may carry. Every other key in the patch is
  // NOT checked here and passes exactly as before — that is the admission rules' job.
  for (const o of ops)
    if (!isLayoutOp(o) && o.type === "setProps")
      assertDisplayConfig(
        Object.fromEntries(Object.entries(o.patch).filter(([k]) => DISPLAY_KEYS.has(k))),
        "display prop"
      );
  const displayEdit = kind === "visual" && ops.length > 0 && ops.every(isDisplayProps);
  const mapped: Operation[] = [];
  for (const o of ops) {
    if (!isLayoutOp(o)) {
      mapped.push(o);
      continue;
    }
    // A component the head does not have is skipped, as the legacy fold skipped it; an op
    // that is not a layout op at all is the client's 400.
    const m = layoutOpsToOperations(ce.experience, [o]);
    const bad = m.findings.find((f) => f.code !== "missing-node");
    if (bad !== undefined) throw new UserFacingError(bad.message, 400);
    mapped.push(...m.ops);
  }
  const applied = applyOperations(ce.experience, mapped);
  if (!applied.ok) throw new UserFacingError(applied.finding.message, 400);
  const stored = storedLabel(kind, label);
  const written = await writeCheckpoint({
    dashboardId,
    ownerId,
    kind,
    ...stored,
    experience: applied.experience,
    fields: prunedFields(ce.fields, applied.experience),
    parentCheckpointId: head.id,
    expectedHeadId: head.id,
  });
  notifyCheckpoint(userId, dashboardId, written.info, stored.editorLabel);
  // A display edit is a conversation turn like a refine (the `/edit` route's chat label): it is
  // recorded and broadcast to every surface, the label editor-only.
  if (displayEdit) {
    await appendChatMessage(dashboardId, {
      author: "user",
      text: REFINED_LABEL,
      editorText: label,
    });
    await appendChatMessage(dashboardId, {
      author: "agent",
      text: UPDATED_REPLY,
      editorText: label,
    });
  }
  const next = await store.getCheckpoint(written.info.id);
  const wire = next ? await experienceWire(next, ownerId, locale) : undefined;
  return { layout: written.layout, checkpointId: written.info.id, ...wire };
}

/**
 * A layout edit's stored label: a refine's (`prompt`) is the owner's or an editor's instruction,
 * so it is stored as the neutral "Refined dashboard" with the instruction editor-only (user
 * ruling); a visual edit's label is the UI's own wording.
 */
function storedLabel(
  kind: "visual" | "prompt",
  label: string
): { label: string; editorLabel?: string } {
  return kind === "prompt" ? { label: REFINED_LABEL, editorLabel: label } : { label };
}

/** The pre-6.1 edit, verbatim, for a head the converter refuses. */
async function applyLayoutOpsLegacy(
  dashboardId: string,
  userId: string,
  head: store.CheckpointRecord,
  ops: LayoutOp[],
  label: string,
  kind: "visual" | "prompt"
): Promise<{ layout: PublicLayoutSchema; checkpointId: string }> {
  const next = applyOpsToArtifacts(head.layout, head.manifest, ops);
  const stored = storedLabel(kind, label);
  const ckpt = await store.saveCheckpoint({
    dashboardId,
    kind,
    ...stored,
    layout: next.layout,
    manifest: next.manifest,
    parentCheckpointId: head.id,
    expectedHeadId: head.id,
  });
  notifyCheckpoint(userId, dashboardId, ckpt, stored.editorLabel);
  return { layout: next.layout, checkpointId: ckpt.id };
}

// ── Deterministic sub-widget edit (no LLM) ───────────────────────────────────
// A client-computed, config-ONLY display projection (hide/show a table column or
// chart series). We never trust the client op beyond a pure display projection:
// it must be a `configure` op on a real component whose config writes only
// whitelisted display keys with string[] values. Server-authoritative chat: the
// instruction + summary are recorded and broadcast to every surface like a refine.

const DISPLAY_KEYS = new Set<string>(DISPLAY_CONFIG_KEYS);

/** A display projection writes only whitelisted display keys, each a string[] (never trust the client op beyond that). */
function assertDisplayConfig(config: Record<string, unknown>, what: string): void {
  for (const [key, value] of Object.entries(config)) {
    if (!DISPLAY_KEYS.has(key))
      throw new UserFacingError(`${what} "${key}" is not allowed here`, 400);
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string"))
      throw new UserFacingError(`${what} "${key}" must be a string array`, 400);
  }
}

/** Whether `op` is a loom-ui `setProps` that touches ONLY display keys (hide/show a column or series). */
function isDisplayProps(op: EditOp): op is Extract<Operation, { type: "setProps" }> {
  return (
    !isLayoutOp(op) &&
    op.type === "setProps" &&
    Object.keys(op.patch).length > 0 &&
    Object.keys(op.patch).every((k) => DISPLAY_KEYS.has(k))
  );
}

export async function applyDeterministicEdit(
  dashboardId: string,
  userId: string,
  instruction: string,
  op: LayoutOp,
  summary: string
): Promise<{ layout: PublicLayoutSchema; checkpointId: string }> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  if (op.op !== "configure") throw new UserFacingError("unsupported edit", 400);
  if (op.title !== undefined || op.priority !== undefined)
    throw new UserFacingError("unsupported edit", 400);
  // The component is a semantic node of the head's Experience; only a head that stayed legacy
  // (the converter refuses it) is checked against the stored layout, until 6.3 deletes that path.
  const ce = await ensureExperience(head);
  const known =
    ce !== undefined
      ? findNode(ce.experience.root, op.componentId)?.kind === "semantic"
      : head.layout.components.some((c) => c.id === op.componentId);
  if (!known) throw new UserFacingError("unknown component", 400);
  assertDisplayConfig(op.config, "config");

  await appendChatMessage(dashboardId, {
    author: "user",
    text: REFINED_LABEL,
    editorText: instruction,
  });
  const applied = await applyLayoutOps(dashboardId, userId, [op], summary, "prompt");
  await appendChatMessage(dashboardId, {
    author: "agent",
    text: UPDATED_REPLY,
    editorText: summary,
  });
  return applied;
}

// ── History: restore + fork ──────────────────────────────────────────────────

export async function restoreCheckpoint(
  dashboardId: string,
  checkpointId: string,
  userId: string
): Promise<{ layout: PublicLayoutSchema; checkpointId: string }> {
  const source = await store.getCheckpoint(checkpointId);
  if (!source || source.dashboardId !== dashboardId) {
    throw new UserFacingError("checkpoint not found", 404);
  }
  const { head, ce: headCe, ownerId } = await headExperience(dashboardId);
  // A historical row is COPIED, never rewritten: a legacy source is converted in memory only.
  const src = await experienceForCopy(source);
  const label = `Restored v${source.seq}`;
  const ckpt =
    src !== undefined
      ? (
          await writeCheckpoint({
            dashboardId,
            ownerId,
            kind: "restore",
            label,
            // The restored content, as the NEXT version of the head (a head that stayed legacy
            // has no version to cite).
            experience: {
              ...src.experience,
              versionHash: "",
              parents: headCe !== undefined ? [headCe.versionHash] : [],
            },
            fields: src.fields,
            ...(src.scripts !== undefined && { scripts: src.scripts }),
            legacy: { layout: source.layout, manifest: source.manifest },
            parentCheckpointId: source.id,
            expectedHeadId: head.id,
          })
        ).info
      : await store.saveCheckpoint({
          dashboardId,
          kind: "restore",
          label,
          layout: source.layout,
          manifest: source.manifest,
          parentCheckpointId: source.id,
          expectedHeadId: head.id,
        });
  notifyCheckpoint(userId, dashboardId, ckpt);
  return { layout: source.layout, checkpointId: ckpt.id };
}

export async function forkDashboard(input: {
  sourceCheckpoint: store.CheckpointRecord;
  newOwner: string;
  titleSuffix?: string;
}): Promise<string> {
  const src = input.sourceCheckpoint;
  const newDashboardId = newId("dash");
  // Converted in memory when the source is legacy: forking never rewrites the SOURCE's rows. The
  // fork is titled from the checkpoint's own title field, not from the stored layout.
  const ce = await experienceForCopy(src);
  const title = `${messageOf(ce !== undefined ? ce.fields.title : src.layout.title)}${input.titleSuffix ?? " (fork)"}`;
  await store.createDashboard({
    id: newDashboardId,
    ownerId: input.newOwner,
    title,
    forkedFrom: src.dashboardId,
  });
  const label = `Forked from ${src.dashboardId} v${src.seq}`;
  const layout = { ...src.layout, blueprintId: newDashboardId, title };
  // A source deleted mid-fork is 404, never a 500; the half-made copy is rolled back (forkGuard).
  return forkOrGone(
    async () => {
      if (ce !== undefined)
        await writeCheckpoint({
          dashboardId: newDashboardId,
          ownerId: input.newOwner,
          kind: "fork",
          label,
          // A fork is a fresh lineage of its own experience.
          experience: {
            ...ce.experience,
            experienceId: newDashboardId,
            versionHash: "",
            parents: [],
          },
          fields: { ...ce.fields, title },
          ...(ce.scripts !== undefined && { scripts: ce.scripts }),
          legacy: { layout, manifest: src.manifest },
        });
      else
        await store.saveCheckpoint({
          dashboardId: newDashboardId,
          kind: "fork",
          label,
          layout,
          manifest: src.manifest,
        });
      return newDashboardId;
    },
    () => store.deleteDashboard(newDashboardId),
    () => store.dashboardExists(src.dashboardId)
  );
}

// ── Sharing ──────────────────────────────────────────────────────────────────

export async function shareDashboard(
  dashboardId: string,
  userId: string,
  mode: ShareMode,
  access: ShareAccess = "review",
  expiresInSeconds?: number
): Promise<string> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  if (mode === "live") {
    // Snapshot is always review-only; live can grant review or edit (co-author).
    return createShare({
      dashboardId,
      mode,
      access,
      checkpointId: head.id,
      createdBy: userId,
      ...(expiresInSeconds !== undefined && { expiresInSeconds }),
    });
  }
  // Snapshot: freeze the sharer's data into the link, tagged with the sharer's
  // region scope so a recipient can only open it if their regions cover it.
  const data = await hydrateAll(head, userId);
  const sharer = await getUser(userId);
  const snapshotId = await store.saveSnapshot({
    dashboardId,
    checkpointId: head.id,
    data,
    scopeRegions: sharer?.allowedRegions ?? [],
  });
  return createShare({
    dashboardId,
    mode,
    access: "review",
    checkpointId: head.id,
    snapshotId,
    createdBy: userId,
    ...(expiresInSeconds !== undefined && { expiresInSeconds }),
  });
}

// ── Draft → Publish lifecycle (Flow 2 §3.2) ──────────────────────────────────

export async function publishDashboard(
  dashboardId: string,
  userId: string
): Promise<PublishResponse> {
  const { head, ce, ownerId } = await headExperience(dashboardId);
  // A publish is itself a checkpoint, so history records when it went live.
  const ckpt =
    ce !== undefined
      ? (
          await writeCheckpoint({
            dashboardId,
            ownerId,
            kind: "publish",
            label: "Published",
            experience: ce.experience,
            fields: ce.fields,
            legacy: { layout: head.layout, manifest: head.manifest },
            parentCheckpointId: head.id,
            expectedHeadId: head.id,
          })
        ).info
      : await store.saveCheckpoint({
          dashboardId,
          kind: "publish",
          label: "Published",
          layout: head.layout,
          manifest: head.manifest,
          parentCheckpointId: head.id,
          expectedHeadId: head.id,
        });
  const { publishedAt } = await store.setPublished(dashboardId, ckpt.id);
  // Bridge to the public link: mint/refresh the token the external app links to.
  // publisherId = userId (publish is owner-only, canManage), the fixed identity all
  // public viewers' data hydrates under.
  const publicToken = await ensurePublishedLink({ dashboardId, publisherId: userId });
  notifyCheckpoint(userId, dashboardId, ckpt);
  return {
    published: true,
    publishedCheckpointId: ckpt.id,
    ...(publishedAt && { publishedAt }),
    publicToken,
    publicUrl: `/p/${publicToken}`,
  };
}

export async function unpublishDashboard(dashboardId: string): Promise<PublishResponse> {
  await store.setPublished(dashboardId, null);
  await revokePublishedLink(dashboardId); // the public URL then 404s
  return { published: false };
}

// ── No-code data-source remapping (Flow 2 §3.1) ──────────────────────────────
// Read and edited as the Experience (slice 6.2, R1): a bound node's provider is the data source,
// a remap is `remapProvider`, and the written version dual-writes through `writeCheckpoint`. Only
// a head the converter refuses keeps the pre-6.1 `*Legacy` path (deleted in 6.3 with the bridge).

export async function authoringView(
  dashboardId: string
): Promise<import("@genui/shared").AuthoringView> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  // A read converts nothing on disk: a row not yet converted is converted in memory.
  const ce = (await experienceOf(head)) ?? (await experienceForCopy(head));
  if (ce === undefined) return authoringViewLegacy(dashboardId, head);
  // Owner-aware contract resolution so a user component shows its real required
  // shape (not "unknown") in the data-binding authoring UI.
  const ownerId = (await store.getDashboard(dashboardId))?.ownerId;
  const sources = await loadScriptSources(ce.experience);
  const components = semanticNodes(ce.experience).map((n) => {
    const bound = boundOf(ce.experience, n);
    const mn = bound === undefined ? undefined : manifestNodeOf(bound);
    const script =
      bound?.spec.reshaping.engine === "QuickJS"
        ? (sources.get(bound.spec.reshaping.scriptRef) ?? "")
        : "";
    return {
      componentId: n.id,
      title: n.label?.fallback ?? n.id,
      type: n.type,
      requiredShape: shapeFor(ownerId, n.type) ?? "unknown",
      outputHandle: n.binding?.handle ?? "",
      priority: n.binding?.priority ?? "P2",
      tool: mn?.tool ?? "",
      params: mn?.params ?? {},
      dependsOn: mn?.dependsOn ?? [],
      expectedSchemaHash: mn?.expectedSchemaHash ?? "",
      reshape: (script !== "" ? "script" : "builtin") as "builtin" | "script",
      reshapeScript: script,
    };
  });
  return { components, catalog: await toolCatalog() };
}

async function toolCatalog(): Promise<import("@genui/shared").ToolCatalogEntry[]> {
  const tools = await listToolInfo();
  return tools.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }));
}

/** The pre-6.1 developer view, for a head the converter refuses. Deleted in 6.3. */
async function authoringViewLegacy(
  dashboardId: string,
  head: store.CheckpointRecord
): Promise<import("@genui/shared").AuthoringView> {
  const ownerId = (await store.getDashboard(dashboardId))?.ownerId;
  const nodeByComponent = new Map(head.manifest.nodes.map((n) => [n.componentId, n]));
  const components = head.layout.components.map((c) => {
    const node = nodeByComponent.get(c.id);
    return {
      componentId: c.id,
      title: messageOf(c.title ?? c.id),
      type: c.type,
      requiredShape: shapeFor(ownerId, c.type) ?? "unknown",
      outputHandle: c.opaqueHandle ?? "",
      priority: c.priority,
      tool: node?.tool ?? "",
      params: node?.params ?? {},
      dependsOn: node?.dependsOn ?? [],
      expectedSchemaHash: node?.expectedSchemaHash ?? "",
      reshape: (node?.reshape.script ? "script" : "builtin") as "builtin" | "script",
      reshapeScript: node?.reshape.script ?? "",
    };
  });
  return { components, catalog: await toolCatalog() };
}

export async function remapComponent(
  dashboardId: string,
  userId: string,
  componentId: string,
  tool: string,
  params: Record<string, unknown>
): Promise<import("@genui/shared").RemapResponse> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  const ce = await ensureExperience(head);
  if (ce === undefined) return remapComponentLegacy(dashboardId, userId, componentId, tool, params);
  const bound = boundNodeById(ce.experience, componentId);
  if (!bound) throw new UserFacingError("component not found", 404);
  const sources = await loadScriptSources(ce.experience);
  const current = manifestNodeOf(
    bound,
    bound.spec.reshaping.engine === "QuickJS"
      ? sources.get(bound.spec.reshaping.scriptRef)
      : undefined
  );

  const tools = await listToolInfo();
  const toolInfo = tools.find((t) => t.name === tool);
  if (!toolInfo) throw new UserFacingError(`unknown tool "${tool}"`, 400);

  // The widget's type may be one of the dashboard OWNER's registered components, so
  // resolve its contract against the owner's catalogue (not just built-ins).
  const ownerId = (await store.getDashboard(dashboardId))?.ownerId;
  const now = new Date();
  const args = resolveParams({ ...current, tool, params, dependsOn: [] }, new Map(), userId, now);

  const remapResult = await runWorkflowSpec(
    singleStepSpec(`remap ${componentId} → ${tool}`, "remap-component", {
      tool,
      componentType: bound.node.type,
      expectedSchemaHash: toolInfo.schemaHash,
      args,
      ...(ownerId !== undefined && { ownerId }),
    }),
    { userId },
    `remap-${newId("x")}`
  );
  const out =
    remapResult.status === "completed" ? stepOutput<RemapOutput>(remapResult.output) : undefined;
  if (out === undefined || !out.ok || out.data === undefined) {
    throw new UserFacingError(out?.error ?? "remap failed");
  }

  // Rebuild just this node's provider; the rest of the Experience is unchanged. A built-in
  // reshaper (no script) means the remap took zero LLM calls.
  const next = providerFor(
    {
      ...current,
      tool,
      params,
      dependsOn: [],
      expectedSchemaHash: toolInfo.schemaHash,
      reshape: out.reshapeScript ? { script: out.reshapeScript } : {},
    },
    new Map()
  );
  const blocking = blockingFindings(next.findings);
  if (next.spec === undefined || blocking.length > 0)
    throw new UserFacingError(blocking[0]?.message ?? "remap failed");
  const applied = apply(ce.experience, {
    type: "remapProvider",
    handle: bound.handle,
    spec: next.spec,
  });
  if (!applied.ok) throw new UserFacingError(applied.finding.message, 400);
  const written = await writeCheckpoint({
    dashboardId,
    ownerId: ownerId ?? userId,
    kind: "remap",
    // Neutral for everyone (user ruling): the tool is provider detail — the developer view has it.
    label: REMAP_LABEL,
    experience: applied.value,
    fields: ce.fields,
    ...(next.script !== undefined && {
      scripts: new Map([[next.spec.reshaping.scriptRef, next.script]]),
    }),
    parentCheckpointId: head.id,
    expectedHeadId: head.id,
  });
  notifyCheckpoint(userId, dashboardId, written.info);
  return {
    checkpointId: written.info.id,
    layout: written.layout,
    data: bound.handle ? { [bound.handle]: out.data } : {},
    reshapeScript: out.reshapeScript ?? "(built-in reshaper — no code)",
  };
}

/** The pre-6.1 remap, verbatim, for a head the converter refuses. Deleted in 6.3. */
async function remapComponentLegacy(
  dashboardId: string,
  userId: string,
  componentId: string,
  tool: string,
  params: Record<string, unknown>
): Promise<import("@genui/shared").RemapResponse> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  const component = head.layout.components.find((c) => c.id === componentId);
  const node = head.manifest.nodes.find((n) => n.componentId === componentId);
  if (!component || !node) throw new UserFacingError("component not found", 404);

  const tools = await listToolInfo();
  const toolInfo = tools.find((t) => t.name === tool);
  if (!toolInfo) throw new UserFacingError(`unknown tool "${tool}"`, 400);

  // The widget's type may be one of the dashboard OWNER's registered components, so
  // resolve its contract against the owner's catalogue (not just built-ins).
  const ownerId = (await store.getDashboard(dashboardId))?.ownerId;
  const now = new Date();
  const args = resolveParams({ ...node, tool, params, dependsOn: [] }, new Map(), userId, now);

  const remapResult = await runWorkflowSpec(
    singleStepSpec(`remap ${componentId} → ${tool}`, "remap-component", {
      tool,
      componentType: component.type,
      expectedSchemaHash: toolInfo.schemaHash,
      args,
      ...(ownerId !== undefined && { ownerId }),
    }),
    { userId },
    `remap-${newId("x")}`
  );
  const out =
    remapResult.status === "completed" ? stepOutput<RemapOutput>(remapResult.output) : undefined;
  if (out === undefined || !out.ok || out.data === undefined) {
    throw new UserFacingError(out?.error ?? "remap failed");
  }

  // Rebuild just this node; the rest of the manifest and layout are unchanged.
  // A built-in reshaper (no script) means the remap took zero LLM calls.
  const reshape = out.reshapeScript ? { script: out.reshapeScript } : {};
  const manifest = {
    nodes: head.manifest.nodes.map((n) =>
      n.componentId === componentId
        ? { ...n, tool, params, dependsOn: [], expectedSchemaHash: toolInfo.schemaHash, reshape }
        : n
    ),
  };
  const ce = await ensureExperience(head);
  const { info: ckpt, layout } = await saveArtifacts({
    dashboardId,
    ownerId: ownerId ?? userId,
    base: ce,
    kind: "remap",
    // Neutral for everyone (user ruling): the tool is provider detail — the developer view has it.
    label: REMAP_LABEL,
    layout: head.layout,
    manifest,
    intent: await intentOf(ce, head),
    parentCheckpointId: head.id,
    expectedHeadId: head.id,
  });
  notifyCheckpoint(userId, dashboardId, ckpt);
  return {
    checkpointId: ckpt.id,
    layout,
    data: node.outputHandle ? { [node.outputHandle]: out.data } : {},
    reshapeScript: out.reshapeScript ?? "(built-in reshaper — no code)",
  };
}

// ── Widget-level A/B (Flow 2) ────────────────────────────────────────────────
// Build the two variant checkpoints for a widget experiment: A = the current
// head, B = a DETACHED checkpoint (off the mainline history) identical to A
// except for the one tested widget. The rest of the A/B pipeline (serve/bucket/
// convert/results) then works unchanged, because both variants are real
// checkpoints.

export async function buildWidgetVariantCheckpoint(
  dashboardId: string,
  userId: string,
  componentId: string,
  variant: import("@genui/shared").WidgetVariant
): Promise<{ variantACheckpointId: string; variantBCheckpointId: string }> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  const ce = await ensureExperience(head);
  if (ce === undefined)
    return buildWidgetVariantCheckpointLegacy(dashboardId, userId, componentId, variant);
  const bound = boundNodeById(ce.experience, componentId);
  if (!bound) throw new UserFacingError("component not found", 404);
  const ownerId = (await store.getDashboard(dashboardId))?.ownerId ?? userId;
  const sources = await loadScriptSources(ce.experience);
  const current = manifestNodeOf(
    bound,
    bound.spec.reshaping.engine === "QuickJS"
      ? sources.get(bound.spec.reshaping.scriptRef)
      : undefined
  );

  const targetType = variant.type ?? bound.node.type;
  const targetTool = variant.tool ?? current.tool;
  const targetParams = variant.params ?? current.params;
  // A different tool or widget type changes the required shape → rebuild the
  // node's data binding (built-in reshaper when available, else LLM).
  const needsNewNode = targetTool !== current.tool || targetType !== bound.node.type;

  let spec = bound.spec;
  let script: string | undefined;
  if (needsNewNode) {
    const tools = await listToolInfo();
    const toolInfo = tools.find((t) => t.name === targetTool);
    if (!toolInfo) throw new UserFacingError(`unknown tool "${targetTool}"`, 400);
    const args = resolveParams(
      { ...current, tool: targetTool, params: targetParams, dependsOn: [] },
      new Map(),
      userId,
      new Date()
    );
    const variantResult = await runWorkflowSpec(
      singleStepSpec(`variant ${componentId} → ${targetTool}`, "remap-component", {
        tool: targetTool,
        componentType: targetType,
        expectedSchemaHash: toolInfo.schemaHash,
        args,
      }),
      { userId },
      `variant-${newId("x")}`
    );
    const out =
      variantResult.status === "completed"
        ? stepOutput<RemapOutput>(variantResult.output)
        : undefined;
    if (out === undefined || !out.ok) {
      throw new UserFacingError(out?.error ?? "couldn't build the variant widget");
    }
    const built = providerFor(
      {
        ...current,
        componentType: targetType,
        tool: targetTool,
        params: targetParams,
        dependsOn: [],
        expectedSchemaHash: toolInfo.schemaHash,
        reshape: out.reshapeScript ? { script: out.reshapeScript } : {},
      },
      new Map()
    );
    const blocking = blockingFindings(built.findings);
    if (built.spec === undefined || blocking.length > 0)
      throw new UserFacingError(blocking[0]?.message ?? "couldn't build the variant widget");
    spec = built.spec;
    script = built.script;
  }

  // B = A except for the one tested widget: its type / title, and its provider when rebuilt. A
  // changed type keeps only the props the new type declares (what the converter did to config).
  const declared = new Set(
    catalogFor(ownerId).entries.find((e) => e.name === targetType)?.props ?? []
  );
  const root = rebuild(ce.experience.root, (n) => {
    if (n.kind !== "semantic" || n.id !== componentId) return n;
    return {
      ...n,
      type: targetType,
      props:
        targetType === n.type
          ? n.props
          : Object.fromEntries(Object.entries(n.props).filter(([k]) => declared.has(k))),
      ...(variant.title !== undefined && { label: toLocalizedText(variant.title) }),
    };
  });
  const experience: Experience = {
    ...ce.experience,
    root,
    providers: needsNewNode
      ? { ...ce.experience.providers, [bound.handle]: spec }
      : ce.experience.providers,
    versionHash: "",
    parents: [ce.versionHash],
  };
  const invalid = validateExperience(experience, catalogFor(ownerId), "web").findings.filter(
    (f) => f.severity === "error"
  );
  if (invalid.length > 0) throw new UserFacingError("couldn't build the variant widget");
  const written = await writeCheckpoint({
    dashboardId,
    ownerId,
    kind: "variant",
    label: `A/B variant B for "${bound.node.label?.fallback ?? componentId}"`,
    experience,
    fields: ce.fields,
    ...(script !== undefined && { scripts: new Map([[spec.reshaping.scriptRef, script]]) }),
    parentCheckpointId: head.id,
    advanceHead: false, // detached — do not move the mainline head
  });
  return { variantACheckpointId: head.id, variantBCheckpointId: written.info.id };
}

/** The pre-6.1 variant builder, verbatim, for a head the converter refuses. Deleted in 6.3. */
async function buildWidgetVariantCheckpointLegacy(
  dashboardId: string,
  userId: string,
  componentId: string,
  variant: import("@genui/shared").WidgetVariant
): Promise<{ variantACheckpointId: string; variantBCheckpointId: string }> {
  const head = await store.getHead(dashboardId);
  if (!head) throw new UserFacingError("dashboard not found", 404);
  const component = head.layout.components.find((c) => c.id === componentId);
  const node = head.manifest.nodes.find((n) => n.componentId === componentId);
  if (!component || !node) throw new UserFacingError("component not found", 404);

  const targetType = variant.type ?? component.type;
  const targetTool = variant.tool ?? node.tool;
  const targetParams = variant.params ?? node.params;
  const targetTitle = variant.title ?? component.title;
  // A different tool or widget type changes the required shape → rebuild the
  // node's data binding (built-in reshaper when available, else LLM).
  const needsNewNode = targetTool !== node.tool || targetType !== component.type;

  let newNode = node;
  if (needsNewNode) {
    const tools = await listToolInfo();
    const toolInfo = tools.find((t) => t.name === targetTool);
    if (!toolInfo) throw new UserFacingError(`unknown tool "${targetTool}"`, 400);
    const args = resolveParams(
      { ...node, tool: targetTool, params: targetParams, dependsOn: [] },
      new Map(),
      userId,
      new Date()
    );
    const variantResult = await runWorkflowSpec(
      singleStepSpec(`variant ${componentId} → ${targetTool}`, "remap-component", {
        tool: targetTool,
        componentType: targetType,
        expectedSchemaHash: toolInfo.schemaHash,
        args,
      }),
      { userId },
      `variant-${newId("x")}`
    );
    const out =
      variantResult.status === "completed"
        ? stepOutput<RemapOutput>(variantResult.output)
        : undefined;
    if (out === undefined || !out.ok) {
      throw new UserFacingError(out?.error ?? "couldn't build the variant widget");
    }
    newNode = {
      ...node,
      componentType: targetType,
      tool: targetTool,
      params: targetParams,
      dependsOn: [],
      expectedSchemaHash: toolInfo.schemaHash,
      reshape: out.reshapeScript ? { script: out.reshapeScript } : {},
    };
  }

  const bComponent = { ...component, type: targetType, title: targetTitle };
  const bLayout = {
    ...head.layout,
    components: head.layout.components.map((c) => (c.id === componentId ? bComponent : c)),
  };
  const bManifest = {
    nodes: head.manifest.nodes.map((n) => (n.componentId === componentId ? newNode : n)),
  };
  const ce = await ensureExperience(head);
  const { info: ckptB } = await saveArtifacts({
    dashboardId,
    ownerId: (await store.getDashboard(dashboardId))?.ownerId ?? userId,
    base: ce,
    kind: "variant",
    label: `A/B variant B for "${component.title ?? componentId}"`,
    layout: bLayout,
    manifest: bManifest,
    intent: await intentOf(ce, head),
    parentCheckpointId: head.id,
    advanceHead: false, // detached — do not move the mainline head
  });
  return { variantACheckpointId: head.id, variantBCheckpointId: ckptB.id };
}
