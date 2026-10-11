import type { Operation } from "@loom-ui/core";
import type { HandleInventory } from "@loom-ui/hydration";
import type { Blueprint } from "@loom/blueprint-runtime";
import type { A2UIView } from "./a2ui.js";
import type { CanonicalDataShape } from "./data.js";
import type { FilterCatalogue, FilterValue } from "./filters.js";
import type {
  ComponentType,
  HydrationPriority,
  PublicLayoutSchema,
  TimeRange,
  View,
} from "./layout.js";

/** Request/response contracts for every HTTP endpoint. */

export interface LoginRequest {
  userId: string;
  /** Required when the server runs in password auth mode (GENUI_AUTH_MODE=password). */
  password?: string;
}
export interface LoginResponse {
  token: string;
  user: UserInfo;
}
export interface UserInfo {
  id: string;
  name: string;
  allowedRegions: string[];
}

export type DashboardStatus = "draft" | "saved";

export interface DashboardSummary {
  id: string;
  title: string;
  status: DashboardStatus;
  ownerId: string;
  updatedAt: string;
  checkpointCount: number;
  /** Draft→Publish lifecycle (Flow 2). */
  published: boolean;
  /** True when the head has advanced past the published checkpoint. */
  hasUnpublishedChanges: boolean;
  publishedAt?: string;
  /** Cumulative LLM tokens spent on this dashboard (generation + every refine). */
  totalTokens?: TokenUsage;
}

// ── The served Experience (spec §3.3) ────────────────────────────────────────
// A dashboard is served as its Blueprint compiled for the viewer's locale, the public handle
// inventory (handle → keyed revision; never a provider) and the dashboard's own fields. The
// title stays a dashboard field: the page renders `dashboard.title`, never `Blueprint.title`.

/** The dashboard fields beside the Experience, localized for the viewer. */
export interface DashboardWire {
  title: string;
  timeRange?: TimeRange;
  filters?: FilterCatalogue;
  views?: View[];
}

export interface ExperienceWire {
  blueprint: Blueprint;
  inventory: HandleInventory;
  dashboard: DashboardWire;
}

/** Present when the dashboard's checkpoint is an Experience; absent on a legacy row. */
export interface ServedExperience {
  blueprint?: Blueprint;
  inventory?: HandleInventory;
  dashboard?: DashboardWire;
}

export interface DashboardDetail extends ServedExperience {
  /** The head's legacy layout, for the studio (edit rights only; absent for a viewer). */
  layout?: PublicLayoutSchema;
  meta: DashboardSummary & {
    currentCheckpointId: string;
    forkedFrom?: string;
  };
  /** How the requester reached this dashboard (Flow 2 access control). */
  access: AccessLevel;
}

export interface GenerateRequest {
  prompt: string;
  /** Flow 2: a full PRD / requirements document to ground the UI in. */
  document?: string;
  /** Generate this page WITHIN a target application: its brand guide grounds the
   * composition and the new page is created already attached to the application. */
  applicationId?: string;
}
/** LLM token usage (input = prompt, output = generated + thinking tokens). */
export interface TokenUsage {
  input: number;
  output: number;
}

/** Compact token count for UI badges: 1234 → "1.2k", 45678 → "46k". */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const k = n / 1000;
  return `${k >= 10 ? Math.round(k) : k.toFixed(1)}k`;
}

export interface GenerateResponse extends ServedExperience {
  dashboardId: string;
  layout: PublicLayoutSchema;
  agentSummary: string;
  /** Tokens this generation consumed, and the dashboard's cumulative total. */
  tokens?: TokenUsage;
  totalTokens?: TokenUsage;
}

export interface RefineRequest {
  prompt: string;
  /** A widget the user clicked as context for this instruction (scopes it). */
  componentId?: string;
}

/** One field of an interactive form (the input UI for a clarification gate). */
export interface FormField {
  name: string;
  label: string;
  kind: "text" | "textarea" | "number" | "select" | "multiselect" | "date" | "checkbox";
  /** Options for a "select" or "multiselect" field. */
  options?: string[];
  placeholder?: string;
  required?: boolean;
  default?: string;
  // ── Per-field validation constraints (enforced by validateForm) ──
  /** Bound for "number" (numeric) and "date" (ISO yyyy-mm-dd, lexicographic). */
  min?: number | string;
  max?: number | string;
  /** Character-length bounds for "text"/"textarea". */
  minLength?: number;
  maxLength?: number;
  /** A regex the value must match ("text"/"textarea"). */
  pattern?: string;
}

/** A form presented to the user; submitting resolves the gate with the values. */
export interface FormSpec {
  fields: FormField[];
  submitLabel?: string;
}

/** A single field's validation failure (see validateForm). */
export interface FieldError {
  field: string;
  message: string;
}

/** The submit action of a "form" OUTPUT component: fill the values into a prompt
 * template ({{fieldName}} placeholders) and generate a new dashboard from it. */
export interface FormSubmit {
  label?: string;
  promptTemplate: string;
}

/** config of a "form" output component (rendered as an interactive form widget). */
export interface FormComponentConfig {
  form: FormSpec;
  submit: FormSubmit;
}

/** config of a "controls" component: an interactive filter/parameter panel. Each
 * field's `name` is the dashboard PARAMETER it binds to (e.g. "region", "category").
 * Submitting re-hydrates every widget whose dataPlan declares that parameter with
 * the chosen value — in place, deterministic, no generation. Generalizes the
 * time-range picker to arbitrary tool parameters. */
export interface ControlsComponentConfig {
  controls: FormSpec;
  submitLabel?: string;
}

/** Result of submitting a form output component. */
export interface FormSubmitResponse {
  dashboardId: string;
  layout: PublicLayoutSchema;
  agentSummary: string;
}

// ── Multi-step wizard ────────────────────────────────────────────────────────
// A wizard is a server-driven sequence of form-gate steps that culminates in
// generating a dashboard. Unlike an "ask the analyst" gate (which attaches to an
// existing dashboard), a wizard runs BEFORE any dashboard exists: the client
// posts values step by step, the durable workflow parks on the next gate each
// time, and the final submission generates a dashboard to navigate to.

/** One step of a running wizard: the form to render plus progress metadata. */
export interface WizardStepView {
  /** The durable workflow execution to resume when the step is submitted. */
  executionId: string;
  /** The gate step's id (its durable correlation key). */
  stepId: string;
  title?: string;
  /** Prompt text shown above the form. */
  question?: string;
  form: FormSpec;
  /** 1-based position of this step. */
  step: number;
  totalSteps: number;
}

/** The outcome of starting or advancing a wizard. */
export type WizardResponse =
  | { status: "step"; view: WizardStepView }
  // The submitted values failed server-side validation — the same step is
  // re-presented with per-field errors; the workflow has NOT advanced.
  | { status: "invalid"; view: WizardStepView; errors: FieldError[] }
  | { status: "done"; dashboardId: string; layout: PublicLayoutSchema; agentSummary: string }
  | { status: "cancelled" };

/** A durable conversation message (A2UI chat surface). */
export interface ChatMessage {
  id: string;
  author: "user" | "agent" | "system";
  text: string;
  kind?:
    | "tool_discovered"
    | "tool_changed"
    | "tool_removed"
    | "drift_repaired"
    | "progress"
    | "error"
    // A workflow parked on a human gate — awaiting an approval or a clarification.
    | "approval"
    | "clarification";
  action?: { label: string; prompt: string };
  /** For a gate message: the workflow execution to resume, choices, and — for a
   * clarification — the form to render. Submitting resumes the workflow. */
  gate?: { executionId: string; gateId: string; choices?: string[]; form?: FormSpec };
  /** A widget this message was scoped to (title), shown as a chip. */
  context?: string;
  /** For an agent reply: server processing time (ms) to answer the user's query —
   * generation, a refine, or the analyst. Shown per message in the chat. */
  durationMs?: number;
}
export interface ChatResponse {
  messages: ChatMessage[];
}

/** Result of asking the analyst / resolving its gate. */
export interface AskResponse {
  // "invalid": the submitted values failed the server's authoritative validation;
  // the gate is NOT resumed — the same form is re-presented with per-field errors.
  status: "gate" | "answered" | "rejected" | "invalid";
  executionId?: string;
  question?: string;
  answer?: string;
  /** For a clarification gate (or an "invalid" re-presentation): the form to show. */
  form?: FormSpec;
  /** For "invalid": the per-field validation errors from the server. */
  errors?: FieldError[];
}
export interface RefineResponse extends ServedExperience {
  layout: PublicLayoutSchema;
  checkpointId: string;
  agentSummary: string;
  /** True when only the layout changed (no data re-fetch needed) — set by the
   * deterministic no-LLM refine path so the client skips re-hydration. */
  dataUnchanged?: boolean;
  /** Tokens this refine consumed (0 for the deterministic no-LLM path), and the
   * dashboard's cumulative total across generation + every refine. */
  tokens?: TokenUsage;
  totalTokens?: TokenUsage;
}

/** LLM-free visual edits from the canvas editor. */
export type LayoutOp =
  | { op: "move"; componentId: string; x: number; y: number }
  | { op: "resize"; componentId: string; x: number; y: number; w: number; h: number }
  | {
      op: "configure";
      componentId: string;
      config: Record<string, unknown>;
      title?: string;
      priority?: HydrationPriority;
    }
  | { op: "remove"; componentId: string };

export interface PatchLayoutRequest {
  /** Legacy layout ops or loom-ui Experience operations (spec §3.4). */
  ops: (LayoutOp | Operation)[];
  label: string;
}
export interface PatchLayoutResponse extends ServedExperience {
  layout: PublicLayoutSchema;
  checkpointId: string;
}

export interface HydrateRequest {
  dashboardId: string;
  /** Share-token hydration for live shared views. */
  shareToken?: string;
  /** Hydrate a specific (historical) checkpoint instead of the head. */
  checkpointId?: string;
  batchId: string;
  requests: {
    componentId: string;
    opaqueHandle: string;
    priority: HydrationPriority;
    /** WIDGET-scoped overrides: same semantics as `params` below, but applied to
     * this component only, layered over the dashboard-level map. A filter only
     * one widget's tool accepts belongs to that widget, and setting it must not
     * disturb a sibling that happens to accept the same parameter name. */
    params?: Record<string, FilterValue>;
  }[];
  /** Override the widgets' baked time tokens with this window (picker-driven). */
  timeRange?: TimeRange;
  /** Control-form overrides: parameter name → value. Applied at hydrate time to
   * every widget whose dataPlan declares that parameter, re-fetching in place (an
   * interactive filter panel; no generation). Empty/blank values clear the filter. */
  params?: Record<string, FilterValue>;
}

export type CheckpointKind =
  | "generate"
  | "prompt"
  | "visual"
  | "repair"
  | "fork"
  | "restore"
  | "remap"
  | "publish"
  /** A detached A/B-variant checkpoint (not on the mainline history). */
  | "variant";

export interface CheckpointInfo {
  id: string;
  seq: number;
  kind: CheckpointKind;
  label: string;
  createdAt: string;
}

export interface CheckpointDetail extends CheckpointInfo {
  /** The legacy public layout (a compat field): sent to EDIT rights only, never to a viewer. */
  layout?: PublicLayoutSchema;
  /** The sealed Experience version this checkpoint is; absent on an unmigrated legacy row. */
  versionHash?: string;
}

export type ShareMode = "live" | "snapshot";

/** Access a share grants (Flow 2 dual-mode). Snapshot shares are always review. */
export type ShareAccess = "review" | "edit";

/** What the current requester may do with a dashboard. */
export type AccessLevel = "owner" | "edit" | "review" | "none";

export interface ShareRequest {
  mode: ShareMode;
  access?: ShareAccess;
  /** Optional link lifetime in seconds; omit for a link that never expires. */
  expiresInSeconds?: number;
}
export interface ShareResponse {
  token: string;
  url: string;
  mode: ShareMode;
  access: ShareAccess;
}

export interface SharedViewResponse extends ExperienceWire {
  dashboardId: string;
  mode: ShareMode;
  access: ShareAccess;
  title: string;
  sharedBy: string;
  sharedAt: string;
  /** Present for snapshot shares: frozen handle → shape payloads. */
  data?: Record<string, CanonicalDataShape>;
}

export interface ForkResponse {
  dashboardId: string;
}

// ── Flow 2: developer authoring ──────────────────────────────────────────────

/** Developer-facing view behind the opaque boundary (owner/editor only). */
export interface AuthoringView {
  components: AuthoringBinding[];
  catalog: ToolCatalogEntry[];
}
export interface AuthoringBinding {
  componentId: string;
  title: string;
  type: string;
  /** The canonical shape this widget requires (e.g. "timeseries"). */
  requiredShape: string;
  /** Opaque handle the client requests for this node's output. */
  outputHandle: string;
  priority: HydrationPriority;
  tool: string;
  params: Record<string, unknown>;
  dependsOn: string[];
  /** Pinned input-schema hash (schema-drift guard). */
  expectedSchemaHash: string;
  /** How the raw tool output becomes the canonical shape. */
  reshape: "builtin" | "script";
  /** The LLM-authored script (empty when reshape is "builtin"). */
  reshapeScript: string;
}
export interface ToolCatalogEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RemapRequest {
  tool: string;
  params: Record<string, unknown>;
}
export interface RemapResponse extends ServedExperience {
  checkpointId: string;
  layout: PublicLayoutSchema;
  /** The remapped handle's fresh data (first paint). */
  data: Record<string, CanonicalDataShape>;
  reshapeScript: string;
}

export interface CommentInfo {
  id: string;
  componentId: string | null;
  authorId: string;
  authorName: string;
  body: string;
  resolved: boolean;
  createdAt: string;
}

export interface PublishResponse {
  published: boolean;
  publishedCheckpointId?: string;
  publishedAt?: string;
  /** Present once a page in an application is published: the public link an
   * external web app links/iframes (blueprint render, no login). */
  publicToken?: string;
  publicUrl?: string;
}

// ── Developer console: applications, navigation, public pages ─────────────────

/** One navigation entry in an application: a label pointing at a page (dashboard). */
export interface NavItem {
  dashboardId: string;
  label: string;
}

/** An application's brand design tokens — a constrained set (no arbitrary CSS) applied
 * to the `--gx-*` custom properties when its published pages render. */
export interface StyleTokens {
  accent?: string;
  bg?: string;
  panel?: string;
  text?: string;
  border?: string;
  radius?: string;
}

/** An application's style guide: brand render tokens + free-text UX guidance (the
 * latter grounds the composer — wiring deferred). */
export interface StyleGuide {
  tokens?: StyleTokens;
  guide?: string;
}

/** The `--gx-*` custom property each StyleTokens key maps to at render time. */
export const STYLE_TOKEN_VARS: Record<keyof StyleTokens, string> = {
  accent: "--gx-accent",
  bg: "--gx-bg",
  panel: "--gx-panel",
  text: "--gx-text",
  border: "--gx-border",
  radius: "--gx-radius",
};

export interface ApplicationSummary {
  id: string;
  ownerId: string;
  name: string;
  /** URL-safe identifier used in the public nav manifest path. */
  slug: string;
  createdAt: string;
  updatedAt: string;
}

export interface Application extends ApplicationSummary {
  nav: NavItem[];
  style: StyleGuide;
  /** Whether this application's published pages require a per-viewer token (NFR3).
   * The signing secret itself is server-only and never returned to any client. */
  viewerAuthRequired: boolean;
}

export interface CreateApplicationRequest {
  name: string;
  slug: string;
}

/** The public navigation manifest an external app renders its own menu from — one
 * entry per PUBLISHED page, with the public token/URL to link to. */
export interface PublicNavItem {
  label: string;
  title: string;
  token: string;
}

/** The public (login-free) page payload: the published checkpoint's compiled wire, plus the
 * owning application's brand tokens (if any) so the page renders on-brand. No legacy layout. */
export interface PublicPageResponse extends ExperienceWire {
  dashboardId: string;
  title: string;
  style?: StyleTokens;
  /** The owning application requires a per-viewer token (NFR3): the embed must send
   * one (X-Viewer-Token) on hydrate, else the data requests are rejected (401). */
  requiresViewerToken?: boolean;
}

// A/B testing
export interface ExperimentSummary {
  id: string;
  name: string;
  dashboardId: string;
  goal: string;
  split: number;
  status: "running" | "stopped";
  createdAt: string;
  /** "dashboard" = two whole checkpoints; "widget" = one widget differs. */
  scope: "dashboard" | "widget";
  /** For widget-scoped experiments: which widget is being tested. */
  componentId?: string;
}

/** What variant B changes about the target widget (unset fields keep A's value). */
export interface WidgetVariant {
  type?: ComponentType;
  tool?: string;
  params?: Record<string, unknown>;
  title?: string;
}
export interface CreateWidgetExperimentRequest {
  componentId: string;
  name: string;
  goal: string;
  split: number;
  variant: WidgetVariant;
}
export interface VariantResult {
  variant: "A" | "B";
  checkpointId: string;
  exposures: number;
  conversions: number;
  rate: number;
}
export interface ExperimentResults {
  experiment: ExperimentSummary;
  variants: VariantResult[];
  /** Relative lift of B over A in conversion rate (%), null if A has no data. */
  liftPct: number | null;
  leader: "A" | "B" | "tie" | null;
}
export interface CreateExperimentRequest {
  name: string;
  goal: string;
  split: number;
  variantACheckpointId: string;
  variantBCheckpointId: string;
}
export interface ServeVariantResponse extends ExperienceWire {
  experimentId: string;
  variant: "A" | "B";
  dashboardId: string;
  /** The variant's checkpoint — the client hydrates THIS, not the head. */
  checkpointId: string;
  /** The variant's dashboard title, in the viewer's locale. */
  title: string;
  goal: string;
}

// Code generation / changelists
export type CodegenTarget = "html" | "react";
export interface CodegenFile {
  path: string;
  language: string;
  contents: string;
}
export interface CodegenResult {
  target: CodegenTarget;
  files: CodegenFile[];
  summary: string;
}
export interface ChangelistInfo {
  id: string;
  dashboardId: string;
  title: string;
  target: CodegenTarget;
  team: string;
  status: "open" | "merged";
  summary: string;
  files: CodegenFile[];
  createdBy: string;
  createdAt: string;
}

export type NotificationType =
  | "tool_discovered"
  | "tool_changed"
  | "tool_removed"
  | "drift_repaired"
  | "comment_added";

export interface NotificationInfo {
  id: string;
  type: NotificationType;
  payload: Record<string, unknown>;
  createdAt: string;
  read: boolean;
}

/** SSE frames pushed on /api/events. */
export type ServerEvent =
  | { kind: "notification"; notification: NotificationInfo }
  | { kind: "checkpoint_created"; dashboardId: string; checkpoint: CheckpointInfo }
  | { kind: "generation_progress"; requestId: string; stage: string }
  // Terminal signal for a tracked generation (settled = completed OR failed),
  // pushed to the acting user's surfaces so a stuck progress bubble is cleared
  // even on failure, where no chat_message/checkpoint_created is ever broadcast.
  | { kind: "generation_settled"; requestId: string }
  | { kind: "comment_added"; dashboardId: string; comment: CommentInfo }
  | { kind: "chat_message"; dashboardId: string; message: ChatMessage }
  // An agent authored a rich A2UI answer panel on this dashboard's agent surface
  // (the folded surface state, all panels — the client renders it whole).
  | { kind: "agent_surface"; dashboardId: string; surface: AgentSurfaceState };

/** The folded agent-answer surface for a dashboard: one A2UI panel per analysis,
 * keyed by the authoring execution id (so a retried turn overwrites, not dupes). */
export interface AgentSurfaceState {
  panels?: Record<string, A2UIView>;
}
