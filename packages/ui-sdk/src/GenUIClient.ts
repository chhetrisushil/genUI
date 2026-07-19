import type {
  CheckpointDetail,
  DashboardDetail,
  DashboardSummary,
  ForkResponse,
  GenerateResponse,
  HydrateRequest,
  HydrationResponse,
  LoginResponse,
  NotificationInfo,
  PatchLayoutRequest,
  PublicLayoutSchema,
  RefineResponse,
  ServerEvent,
  ShareMode,
  ShareResponse,
  SharedViewResponse,
  UserInfo,
} from "@genui/shared";

// The transport half of the headless Core Controller: typed fetch wrappers,
// bearer auth, and the SSE subscription. Framework-free by design — usable
// from Lit, a terminal, or a test with equal ease.

export interface CanonicalResults {
  data?: Record<string, unknown>;
}

export class GenUIClient {
  private token: string | undefined;
  private events: EventSource | undefined;
  private readonly eventListeners = new Set<(event: ServerEvent) => void>();

  constructor(private readonly baseUrl: string = "") {}

  get authToken(): string | undefined {
    return this.token;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...(body !== undefined && { "content-type": "application/json" }),
        ...(this.token !== undefined && { authorization: `Bearer ${this.token}` }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const payload = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new ApiError(payload.error ?? `HTTP ${res.status}`, res.status);
    }
    return payload;
  }

  async login(userId: string): Promise<LoginResponse> {
    const res = await this.request<LoginResponse>("POST", "/api/auth/login", { userId });
    this.token = res.token;
    return res;
  }

  listUsers(): Promise<{ users: UserInfo[] }> {
    return this.request("GET", "/api/users");
  }

  listDashboards(): Promise<{ dashboards: DashboardSummary[] }> {
    return this.request("GET", "/api/dashboards");
  }

  getDashboard(id: string): Promise<DashboardDetail> {
    return this.request("GET", `/api/dashboards/${id}`);
  }

  deleteDashboard(id: string): Promise<{ ok: boolean }> {
    return this.request("DELETE", `/api/dashboards/${id}`);
  }

  renameDashboard(id: string, title: string): Promise<{ ok: boolean }> {
    return this.request("PATCH", `/api/dashboards/${id}/title`, { title });
  }

  generate(prompt: string, requestId: string): Promise<GenerateResponse & CanonicalResults> {
    return this.request("POST", "/api/generate", { prompt, requestId });
  }

  refine(
    dashboardId: string,
    prompt: string,
    requestId: string
  ): Promise<RefineResponse & CanonicalResults> {
    return this.request("POST", `/api/dashboards/${dashboardId}/refine`, { prompt, requestId });
  }

  patchLayout(dashboardId: string, body: PatchLayoutRequest): Promise<{ layout: PublicLayoutSchema; checkpointId: string }> {
    return this.request("PATCH", `/api/dashboards/${dashboardId}/layout`, body);
  }

  hydrate(body: HydrateRequest): Promise<HydrationResponse> {
    return this.request("POST", "/api/hydrate", body);
  }

  listCheckpoints(dashboardId: string): Promise<{ checkpoints: CheckpointDetail[] }> {
    return this.request("GET", `/api/dashboards/${dashboardId}/checkpoints`);
  }

  restoreCheckpoint(dashboardId: string, checkpointId: string): Promise<{ layout: PublicLayoutSchema; checkpointId: string }> {
    return this.request("POST", `/api/dashboards/${dashboardId}/checkpoints/${checkpointId}/restore`);
  }

  forkCheckpoint(dashboardId: string, checkpointId: string): Promise<ForkResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/checkpoints/${checkpointId}/fork`);
  }

  share(dashboardId: string, mode: ShareMode): Promise<ShareResponse> {
    return this.request("POST", `/api/dashboards/${dashboardId}/share`, { mode });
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

  /** Open (or reuse) the SSE stream; returns an unsubscribe function. */
  onEvent(listener: (event: ServerEvent) => void): () => void {
    this.eventListeners.add(listener);
    if (this.events === undefined && this.token !== undefined) {
      this.events = new EventSource(`${this.baseUrl}/api/events?token=${this.token}`);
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
    readonly status: number
  ) {
    super(message);
  }
}
