import type {
  AgentSurfaceState,
  Application,
  ApplicationSummary,
  AskResponse,
  AuthModeResponse,
  AuthoringView,
  ChangelistInfo,
  ChatMessage,
  CheckpointDetail,
  CodegenResult,
  CodegenTarget,
  CommentInfo,
  CreateExperimentRequest,
  CreateWidgetExperimentRequest,
  DashboardDetail,
  DashboardSummary,
  DisplayEditOp,
  ExperimentResults,
  ExperimentSummary,
  ForkResponse,
  GenerateResponse,
  HydrateRequest,
  HydrationResponse,
  LoginResponse,
  NavItem,
  NotificationInfo,
  PatchLayoutRequest,
  PatchLayoutResponse,
  PublicPageResponse,
  PublishResponse,
  RefineResponse,
  RemapRequest,
  RemapResponse,
  ServeVariantResponse,
  ServerEvent,
  ShareAccess,
  ShareMode,
  ShareResponse,
  SharedViewResponse,
  StyleGuide,
  UserComponentInfo,
  UserComponentInput,
  UserInfo,
  WizardResponse,
} from "@genui/shared";

// The transport half of the headless Core Controller: typed fetch wrappers,
// bearer auth, and the SSE subscription. Framework-free by design — usable
// from Lit, a terminal, or a test with equal ease.

export interface CanonicalResults {
  data?: Record<string, unknown>;
}

/** Default ceiling on one queued layout write. */
export const DEFAULT_WRITE_TIMEOUT_MS = 30_000;

export class GenUIClient {
  private token: string | undefined;
  private events: EventSource | undefined;
  private readonly eventListeners = new Set<(event: ServerEvent) => void>();

  /** When set, all dashboard requests carry this guest-access share token. */
  shareToken?: string;

  /**
   * The locale to render GENERATED content in — dashboard titles, notes, measure
   * names — sent as Accept-Language so the server projects its response into it.
   *
   * Set from the app's locale picker rather than left to the browser's own header:
   * a viewer who picks German in the UI expects the dashboard's words to follow,
   * whatever their browser was configured with years ago.
   */
  locale?: string;

  /**
   * How long a queued layout WRITE (`patchLayout`, `deterministicEdit`) may stay in flight before
   * it is aborted with a {@link WriteTimeoutError}, so one stuck request cannot freeze the
   * serialized write queue. Reads, generation, and streams have no timeout.
   *
   * A timeout is an UNKNOWN outcome: the aborted write may still land on the server.
   * `DashboardStore` re-fetches the dashboard and shows the server's layout. Residual: the
   * layout routes take no client-supplied compare-and-swap token (the server reads the head
   * itself and CASes on it, so concurrent server-side writes cannot fork history, but the
   * client cannot order them), so the next queued write may be processed before the aborted
   * one, and an aborted write can land after the reconciling re-fetch. The next
   * successful write or reload shows the server's final state.
   */
  writeTimeoutMs = DEFAULT_WRITE_TIMEOUT_MS;

  constructor(private readonly baseUrl: string = "") {}

  get authToken(): string | undefined {
    return this.token;
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number
  ): Promise<T> {
    // Timeout only when the caller asks (queued writes); otherwise behaviour is unchanged.
    const controller = timeoutMs !== undefined ? new AbortController() : undefined;
    let timedOut = false;
    const timer =
      controller !== undefined && timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(body !== undefined && { "content-type": "application/json" }),
          ...(this.token !== undefined && { authorization: `Bearer ${this.token}` }),
          ...(this.shareToken !== undefined && { "x-share-token": this.shareToken }),
          ...(this.locale !== undefined && { "accept-language": this.locale }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        ...(controller !== undefined && { signal: controller.signal }),
      });
      // An abort that fires after the headers arrive rejects the body read: that is a timeout, not
      // an empty body. Only a parse failure on a non-aborted response is swallowed.
      const payload = (await res.json().catch((e: unknown) => {
        if (timedOut) throw e;
        return {};
      })) as T & { error?: string };
      if (timedOut) throw new WriteTimeoutError(method, path, timeoutMs as number);
      if (!res.ok) {
        throw new ApiError(
          payload.error ?? `HTTP ${res.status}`,
          res.status,
          (payload as { archived?: unknown }).archived === true
        );
      }
      return payload;
    } catch (err) {
      if (timedOut) throw new WriteTimeoutError(method, path, timeoutMs as number);
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** Which sign-in the server expects. Public: callable before anyone is authenticated. */
  async authMode(): Promise<AuthModeResponse> {
    try {
      return await this.request("GET", "/api/auth/mode");
    } catch (err) {
      // ONLY a 404 means "an older server without the endpoint" (the demo picker). Any other
      // failure (a 5xx, a network blip) is not evidence of open mode: let the caller show it.
      if (err instanceof ApiError && err.status === 404) return { authMode: "open" };
      throw err;
    }
  }

  /**
   * Sign in. `password` is required when the server runs `GENUI_AUTH_MODE=password` and ignored in
   * open (demo) mode. It is sent in the request body only: never kept on the client, never logged.
   * A rejected sign-in is an `ApiError` with status 401 and the same message for an unknown user and
   * a wrong password (see `isInvalidCredentials`).
   */
  async login(userId: string, password?: string): Promise<LoginResponse> {
    const res = await this.request<LoginResponse>("POST", "/api/auth/login", {
      userId,
      ...(password !== undefined && password !== "" && { password }),
    });
    this.token = res.token;
    return res;
  }

  /** Revoke the session token server-side and forget it here. Safe to call when signed out. */
  async logout(): Promise<void> {
    const revoking = this.token;
    try {
      if (revoking !== undefined) await this.request("POST", "/api/auth/logout", {});
    } finally {
      // A re-login that finished while the revoke was in flight owns a NEW token: keep it.
      if (this.token === revoking) this.token = undefined;
    }
  }

  listUsers(): Promise<{ users: UserInfo[] }> {
    return this.request("GET", "/api/users");
  }

  listDashboards(): Promise<{ dashboards: DashboardSummary[] }> {
    return this.request("GET", "/api/dashboards");
  }

  // ── User-registered components (owner-scoped BYO catalogue) ──────────────
  listComponents(): Promise<{ components: UserComponentInfo[] }> {
    return this.request("GET", "/api/components");
  }

  createComponent(input: UserComponentInput): Promise<{ component: UserComponentInfo }> {
    return this.request("POST", "/api/components", input);
  }

  deleteComponent(type: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/api/components/${type}`);
  }

  /**
   * `timeoutMs` bounds this read (used by the write-timeout reconcile); omitted, it never times out.
   * `checkpointId` reads that history entry's Experience instead of the head's. The id and the
   * checkpoint id are encoded here, so callers pass them raw.
   */
  getDashboard(
    id: string,
    opts?: { timeoutMs?: number; checkpointId?: string }
  ): Promise<DashboardDetail> {
    const query =
      opts?.checkpointId !== undefined
        ? `?checkpointId=${encodeURIComponent(opts.checkpointId)}`
        : "";
    return this.request(
      "GET",
      `/api/dashboards/${encodeURIComponent(id)}${query}`,
      undefined,
      opts?.timeoutMs
    );
  }

  deleteDashboard(id: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/api/dashboards/${id}`);
  }

  renameDashboard(id: string, title: string): Promise<{ ok: boolean }> {
    return this.request("PATCH", `/api/dashboards/${id}/title`, { title });
  }

  generate(
    prompt: string,
    requestId: string,
    document?: string,
    /** Generate this page within a target application (grounds on its brand guide
     * and creates the page already attached to the application). */
    applicationId?: string
  ): Promise<GenerateResponse & CanonicalResults> {
    return this.request("POST", "/api/generate", { prompt, requestId, document, applicationId });
  }

  /** Create a dashboard whose content is an interactive report-builder form. */
  newReportForm(): Promise<{ dashboardId: string }> {
    return this.request("POST", "/api/forms/new");
  }

  /** Submit a form output component: generate a new dashboard from the values. */
  submitForm(
    promptTemplate: string,
    values: Record<string, unknown>,
    requestId: string
  ): Promise<GenerateResponse & CanonicalResults> {
    return this.request("POST", "/api/forms/submit", { promptTemplate, values, requestId });
  }

  /** Start the multi-step report wizard — parks on its first form step. With a
   * prompt, the wizard is LLM-authored to fit the request; without, it's the
   * fixed report preset. */
  startWizard(prompt?: string): Promise<WizardResponse> {
    return this.request("POST", "/api/wizards/new", prompt !== undefined ? { prompt } : {});
  }

  /** Advance the wizard: submit the current step's values (→ next step or the
   * generated dashboard), or cancel to abandon the run. */
  respondWizard(
    executionId: string,
    payload: { cancel?: boolean; values?: Record<string, unknown> }
  ): Promise<WizardResponse> {
    return this.request("POST", "/api/wizards/respond", { executionId, ...payload });
  }

  refine(
    dashboardId: string,
    prompt: string,
    requestId: string,
    componentId?: string
  ): Promise<RefineResponse & CanonicalResults> {
    return this.request("POST", `/api/dashboards/${dashboardId}/refine`, {
      prompt,
      requestId,
      componentId,
    });
  }

  patchLayout(dashboardId: string, body: PatchLayoutRequest): Promise<PatchLayoutResponse> {
    return this.request(
      "PATCH",
      `/api/dashboards/${dashboardId}/layout`,
      body,
      this.writeTimeoutMs
    );
  }

  /** Apply a deterministic (no-LLM) sub-widget display edit — a config-only
   * projection like hiding a table column or chart series. The server validates
   * the op, persists a checkpoint, and records+broadcasts the chat exchange. */
  deterministicEdit(
    dashboardId: string,
    instruction: string,
    op: DisplayEditOp,
    summary: string
  ): Promise<{ checkpointId: string }> {
    return this.request(
      "POST",
      `/api/dashboards/${dashboardId}/edit`,
      { instruction, op, summary },
      this.writeTimeoutMs
    );
  }

  hydrate(body: HydrateRequest): Promise<HydrationResponse> {
    return this.request("POST", "/api/hydrate", body);
  }

  /** Ask the data-analyst agent a question — parks on an approval gate first. */
  ask(dashboardId: string, question: string): Promise<AskResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/ask`, { question });
  }

  /** Resolve a parked gate: submit form values → the agent runs; cancel → abandon it. */
  respondGate(
    dashboardId: string,
    executionId: string,
    payload: { cancel?: boolean; values?: Record<string, unknown> }
  ): Promise<AskResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/respond`, {
      executionId,
      ...payload,
    });
  }

  listCheckpoints(dashboardId: string): Promise<{ checkpoints: CheckpointDetail[] }> {
    return this.request("GET", `/api/dashboards/${dashboardId}/checkpoints`);
  }

  /** The durable agent-answer surface (A2UI panels the data-analyst authored),
   * folded — the render baseline for a dashboard's analysis panels. */
  getAgentSurface(dashboardId: string): Promise<{ surface: AgentSurfaceState }> {
    return this.request("GET", `/api/dashboards/${dashboardId}/agent-surface`);
  }

  getChat(dashboardId: string): Promise<{ messages: ChatMessage[] }> {
    return this.request("GET", `/api/dashboards/${dashboardId}/chat`);
  }

  restoreCheckpoint(dashboardId: string, checkpointId: string): Promise<{ checkpointId: string }> {
    return this.request(
      "POST",
      `/api/dashboards/${dashboardId}/checkpoints/${checkpointId}/restore`
    );
  }

  forkCheckpoint(dashboardId: string, checkpointId: string): Promise<ForkResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/checkpoints/${checkpointId}/fork`);
  }

  share(dashboardId: string, mode: ShareMode, access?: ShareAccess): Promise<ShareResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/share`, { mode, access });
  }

  // ── Developer console: applications, navigation, pages ──────────────────────
  listApplications(): Promise<{ applications: ApplicationSummary[] }> {
    return this.request("GET", "/api/applications");
  }
  createApplication(input: { name: string; slug: string }): Promise<{ id: string }> {
    return this.request("POST", "/api/applications", input);
  }
  getApplication(id: string): Promise<Application> {
    return this.request("GET", `/api/applications/${id}`);
  }
  /** Pages (dashboards) belonging to an application. */
  listPages(applicationId: string): Promise<{ pages: DashboardSummary[] }> {
    return this.request("GET", `/api/applications/${applicationId}/pages`);
  }
  /** Add an existing (authored) dashboard to an application as a page, or detach it
   * (applicationId = null). */
  setPageApplication(dashboardId: string, applicationId: string | null): Promise<{ ok: boolean }> {
    return this.request("PATCH", `/api/dashboards/${dashboardId}/application`, { applicationId });
  }
  setNav(applicationId: string, nav: NavItem[]): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/applications/${applicationId}/nav`, { nav });
  }
  /** Set an application's brand style guide (render tokens + guidance). */
  setApplicationStyle(applicationId: string, style: StyleGuide): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/applications/${applicationId}/style`, style);
  }
  /** Configure an application's per-viewer auth (NFR3). The secret is write-only;
   * `secret: null` clears it. Pass `required` to toggle enforcement. */
  setApplicationViewerAuth(
    applicationId: string,
    input: { required?: boolean; secret?: string | null }
  ): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/applications/${applicationId}/viewer-auth`, input);
  }

  // ── Public (login-free) page rendering — for the embed + external clients ────
  getPublicPage(token: string): Promise<PublicPageResponse> {
    return this.request("GET", `/api/public/pages/${token}`);
  }
  hydratePublic(
    token: string,
    body: { requests: HydrateRequest["requests"]; timeRange?: HydrateRequest["timeRange"] }
  ): Promise<HydrationResponse> {
    return this.request("POST", `/api/public/pages/${token}/hydrate`, body);
  }

  // ── Flow 2: developer authoring ─────────────────────────────────────────────
  publish(dashboardId: string): Promise<PublishResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/publish`);
  }
  unpublish(dashboardId: string): Promise<PublishResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/unpublish`);
  }
  authoring(dashboardId: string): Promise<AuthoringView> {
    return this.request("GET", `/api/dashboards/${dashboardId}/authoring`);
  }
  remap(dashboardId: string, componentId: string, body: RemapRequest): Promise<RemapResponse> {
    return this.request(
      "POST",
      `/api/dashboards/${dashboardId}/components/${componentId}/remap`,
      body
    );
  }
  listComments(dashboardId: string): Promise<{ comments: CommentInfo[] }> {
    return this.request("GET", `/api/dashboards/${dashboardId}/comments`);
  }
  addComment(dashboardId: string, componentId: string | null, body: string): Promise<CommentInfo> {
    return this.request("POST", `/api/dashboards/${dashboardId}/comments`, { componentId, body });
  }
  resolveComment(
    dashboardId: string,
    commentId: string,
    resolved: boolean
  ): Promise<{ ok: boolean }> {
    return this.request(
      "POST",
      `/api/dashboards/${dashboardId}/comments/${commentId}/${resolved ? "resolve" : "reopen"}`
    );
  }
  deleteComment(dashboardId: string, commentId: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/api/dashboards/${dashboardId}/comments/${commentId}`);
  }
  listExperiments(dashboardId: string): Promise<{ experiments: ExperimentSummary[] }> {
    return this.request("GET", `/api/dashboards/${dashboardId}/experiments`);
  }
  createExperiment(dashboardId: string, body: CreateExperimentRequest): Promise<ExperimentSummary> {
    return this.request("POST", `/api/dashboards/${dashboardId}/experiments`, body);
  }
  createWidgetExperiment(
    dashboardId: string,
    body: CreateWidgetExperimentRequest
  ): Promise<ExperimentSummary> {
    return this.request("POST", `/api/dashboards/${dashboardId}/widget-experiments`, body);
  }
  experimentResults(experimentId: string): Promise<ExperimentResults> {
    return this.request("GET", `/api/experiments/${experimentId}/results`);
  }
  serveVariant(experimentId: string, userKey: string): Promise<ServeVariantResponse> {
    return this.request(
      "GET",
      `/api/experiments/${experimentId}/serve?user=${encodeURIComponent(userKey)}`
    );
  }
  convertExperiment(experimentId: string, userKey: string): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/experiments/${experimentId}/convert`, { user: userKey });
  }
  setExperimentStatus(
    experimentId: string,
    status: "running" | "stopped"
  ): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/experiments/${experimentId}/status`, { status });
  }
  codegen(dashboardId: string, target: CodegenTarget): Promise<CodegenResult> {
    return this.request("POST", `/api/dashboards/${dashboardId}/codegen`, { target });
  }
  createChangelist(
    dashboardId: string,
    target: CodegenTarget,
    team: string
  ): Promise<ChangelistInfo> {
    return this.request("POST", `/api/dashboards/${dashboardId}/changelists`, { target, team });
  }
  listChangelists(): Promise<{ changelists: ChangelistInfo[] }> {
    return this.request("GET", "/api/changelists");
  }
  mergeChangelist(id: string): Promise<{ ok: boolean }> {
    return this.request("POST", `/api/changelists/${id}/merge`);
  }

  getShared(token: string): Promise<SharedViewResponse> {
    return this.request("GET", `/api/shared/${token}`);
  }

  forkShared(token: string): Promise<ForkResponse> {
    return this.request("POST", `/api/shared/${token}/fork`);
  }

  listNotifications(): Promise<{ notifications: NotificationInfo[] }> {
    return this.request("GET", "/api/notifications");
  }

  markNotificationsRead(): Promise<{ ok: boolean }> {
    return this.request("POST", "/api/notifications/read");
  }

  /** Open (or reuse) the SSE stream; returns an unsubscribe function.
   *
   * Framework-free: `EventSource` is a browser/global API. In a host that lacks it
   * (e.g. an older Node without the global), the listener is still registered but no
   * live stream is opened — the client degrades gracefully instead of throwing, so
   * it stays "usable from a terminal". */
  onEvent(listener: (event: ServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    const ES = (globalThis as { EventSource?: typeof EventSource }).EventSource;
    if (this.events === undefined && this.token !== undefined && ES !== undefined) {
      this.events = new ES(`${this.baseUrl}/api/events?token=${this.token}`);
      this.events.onmessage = (msg) => {
        try {
          const event = JSON.parse(msg.data as string) as ServerEvent;
          for (const l of [...this.eventListeners]) l(event);
        } catch {
          // ignore malformed frames
        }
      };
    }
    return () => this.eventListeners.delete(listener);
  }

  closeEvents(): void {
    this.events?.close();
    this.events = undefined;
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The 410 body said `{ archived: true }`: the dashboard version exists but is archived (6.3). */
    readonly archived = false
  ) {
    super(message);
  }
}

/** True for the server's single 401 answer to a failed sign-in (unknown user and wrong password alike). */
export function isInvalidCredentials(err: unknown): boolean {
  return (err as { status?: unknown } | null)?.status === 401;
}

/** A queued layout write exceeded `GenUIClient.writeTimeoutMs` and was aborted. */
export class WriteTimeoutError extends ApiError {
  constructor(
    method: string,
    path: string,
    readonly timeoutMs: number
  ) {
    super(`${method} ${path} timed out after ${timeoutMs}ms`, 0);
    this.name = "WriteTimeoutError";
  }
}
