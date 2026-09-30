import { messageOf } from "@genui/i18n";
import { msg, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type {
  AccessLevel,
  AuthoringBinding,
  CanonicalDataShape,
  CheckpointDetail,
  CommentInfo,
  FilterValue,
  LayoutOp,
  TimeRange,
  TokenUsage,
  ToolCatalogEntry,
  UIComponent,
} from "@genui/shared";
import { deepEqual, formatTokens, trySubWidgetProjection } from "@genui/shared";
import { DashboardStore, HydrationController, WriteTimeoutError } from "@genui/ui-sdk";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { watch } from "../lib/signal-controller.js";
import { go } from "../router.js";
import { client, session, showToast } from "../state.js";
import "../studio/canvas-grid.js";
import "../studio/chat-panel.js";
import "../studio/history-drawer.js";
import "../studio/share-dialog.js";
import "../studio/comments-panel.js";
import "../studio/codegen-dialog.js";
import "../studio/components-dialog.js";
import "../studio/experiment-dialog.js";
import "../studio/execution-plan-panel.js";
import "../studio/widget-experiment-dialog.js";
import type { AuthoringView } from "@genui/shared";

type Mode = "preview" | "edit";

/** A layout write's failure for a toast: a timeout gets a friendly line, never the raw request path. */
function writeErrorText(err: unknown): string {
  if (err instanceof WriteTimeoutError)
    return t("Saving took too long — reloaded the latest version");
  return err instanceof Error ? err.message : String(err);
}

@customElement("studio-page")
export class StudioPage extends LitElement {
  @property() dashboardId = "";
  @property({ type: Boolean }) autofocusRefine = false;
  /** Set when opened via an editor share (guest co-author). */
  @property() guestShareToken = "";
  @state() private mode: Mode = "preview";
  @state() private dashTitle = "";
  @state() private accessLevel: AccessLevel = "owner";
  @state() private shareOpen = false;
  @state() private historyOpen = true;
  @state() private notFound = false;
  @state() private published = false;
  @state() private unpublishedChanges = false;
  @state() private menuOpen = false;
  @state() private commentsOpen = false;
  @state() private focusedComponent: string | null = null;
  @state() private comments: CommentInfo[] = [];
  @state() private bindings = new Map<string, AuthoringBinding>();
  @state() private catalog: ToolCatalogEntry[] = [];
  @state() private codegenOpen = false;
  @state() private componentsOpen = false;
  @state() private experimentsOpen = false;
  @state() private planOpen = false;
  @state() private authoringView: AuthoringView | null = null;
  @state() private abTestComponent: string | null = null;
  /** A widget the user clicked to reference in the chat composer. */
  @state() private refineContext: string | null = null;
  /** Session-local picker selection; defaults to the layout's derived window. */
  @state() private selectedRange?: TimeRange;
  /** Cumulative LLM tokens spent on this dashboard, and the last refine's own cost. */
  @state() private totalTokens: TokenUsage = { input: 0, output: 0 };
  @state() private lastRefineTokens: TokenUsage | null = null;

  private store!: DashboardStore;
  private hydration!: HydrationController;
  /** A checkpoint-scoped controller for previewing history (read-only). */
  @state() private historyHydration: HydrationController | null = null;

  constructor() {
    super();
    localized(this);
  }
  private unsubEvents?: () => void;

  private get canEdit(): boolean {
    return this.accessLevel === "owner" || this.accessLevel === "edit";
  }
  private get isOwner(): boolean {
    return this.accessLevel === "owner";
  }

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
    }
    .topbar {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 8px 16px;
      border-bottom: 1px solid var(--gx-border);
      background: var(--gx-panel);
      flex: none;
    }
    .title-input {
      background: none;
      border: 1px solid transparent;
      color: var(--gx-text);
      font: inherit;
      font-size: 15px;
      font-weight: 650;
      border-radius: 8px;
      padding: 5px 8px;
      min-width: 120px;
      width: 34ch;
      outline: none;
    }
    .title-input:hover,
    .title-input:focus {
      border-color: var(--gx-border);
      background: var(--gx-panel-2);
    }
    .seg {
      display: flex;
      border: 1px solid var(--gx-border);
      border-radius: 9px;
      overflow: hidden;
    }
    .seg button {
      background: var(--gx-panel-2);
      border: none;
      color: var(--gx-text-dim);
      font: inherit;
      font-size: 12.5px;
      padding: 7px 14px;
      cursor: pointer;
    }
    .seg button.active {
      background: var(--gx-accent);
      color: white;
      font-weight: 600;
    }
    .spacer {
      flex: 1;
    }
    .tokens {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 12px;
      color: var(--gx-text-dim);
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 999px;
      padding: 5px 11px;
      white-space: nowrap;
      cursor: default;
    }
    .tokens .delta {
      color: var(--gx-accent);
      font-weight: 600;
    }
    .btn {
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 9px;
      padding: 7px 13px;
      font: inherit;
      font-size: 12.5px;
      cursor: pointer;
    }
    .btn:hover {
      border-color: var(--gx-accent);
    }
    .btn.primary {
      background: var(--gx-accent);
      border-color: var(--gx-accent);
      color: white;
      font-weight: 600;
    }
    .btn.on {
      border-color: var(--gx-accent);
      color: var(--gx-text);
    }
    .btn.published {
      border-color: #38bdf8;
      color: #38bdf8;
    }
    .guest {
      font-size: 11px;
      color: #34d399;
      background: rgba(52, 211, 153, 0.12);
      border-radius: 6px;
      padding: 3px 8px;
    }
    .menu {
      position: relative;
    }
    .dropdown {
      position: absolute;
      top: 38px;
      inset-inline-end: 0;
      z-index: 40;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 10px;
      padding: 6px;
      width: 240px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
    }
    .dropdown button {
      display: block;
      width: 100%;
      text-align: start;
      background: none;
      border: none;
      color: var(--gx-text);
      font: inherit;
      font-size: 12.5px;
      padding: 8px;
      border-radius: 6px;
      cursor: pointer;
    }
    .dropdown button:hover {
      background: var(--gx-panel);
    }
    .dropdown .hint {
      font-size: 11px;
      color: var(--gx-text-dim);
      padding: 6px 8px 8px;
      line-height: 1.4;
      border-bottom: 1px solid var(--gx-border);
      margin-bottom: 4px;
    }
    .body {
      flex: 1;
      display: flex;
      min-height: 0;
    }
    .canvas-col {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      background: var(--gx-bg);
    }
    .banner {
      background: rgba(251, 191, 36, 0.1);
      border-bottom: 1px solid rgba(251, 191, 36, 0.4);
      color: #fbbf24;
      font-size: 12.5px;
      padding: 8px 16px;
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .banner button {
      background: none;
      border: 1px solid rgba(251, 191, 36, 0.5);
      color: #fbbf24;
      border-radius: 7px;
      padding: 4px 10px;
      font: inherit;
      font-size: 11.5px;
      cursor: pointer;
    }
    .missing {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      color: var(--gx-text-dim);
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    // Guest co-authors carry a share token on every dashboard request.
    if (this.guestShareToken) client.shareToken = this.guestShareToken;
    this.hydration = new HydrationController(
      (req) => client.hydrate(req),
      this.dashboardId,
      this.guestShareToken || undefined
    );
    this.store = new DashboardStore(client, this.hydration, this.dashboardId);
    watch(
      this,
      this.store.layout,
      this.store.chat,
      this.store.agentPanels,
      this.store.checkpoints,
      this.store.busy,
      this.store.viewingCheckpoint,
      session
    );
    this.unsubEvents = client.onEvent((e) => {
      this.store.handleServerEvent(e);
      if (e.kind === "comment_added" && e.dashboardId === this.dashboardId)
        void this.loadComments();
      // Live multi-viewer chat sync: a co-author's exchange on this dashboard.
      if (e.kind === "chat_message" && e.dashboardId === this.dashboardId) {
        this.store.appendServerMessage(e.message);
      }
      // Live agent-answer panels: the data-analyst authored/updated a surface.
      if (e.kind === "agent_surface" && e.dashboardId === this.dashboardId) {
        this.store.setAgentSurface(e.surface);
      }
      // Live dashboard-state sync: a new head checkpoint (this or another
      // surface / a co-author) — reload the layout + re-hydrate.
      if (e.kind === "checkpoint_created" && e.dashboardId === this.dashboardId) {
        void this.syncFromHead();
      }
    });
    void this.load();
  }

  disconnectedCallback(): void {
    this.unsubEvents?.();
    if (this.guestShareToken) client.shareToken = undefined;
    super.disconnectedCallback();
  }

  /** Reload the layout from the current head when it moved (this or another
   * surface, or a co-author). A no-op when the head already matches our layout
   * (e.g. our own just-applied edit) or while previewing a historical checkpoint. */
  private async syncFromHead(): Promise<void> {
    if (this.store.viewingCheckpoint.get() != null) return;
    // Our OWN refine is mid-flight and applies a targeted update (keyed layout +
    // seeded data for just the changed widgets). The server also broadcasts our
    // refine's checkpoint_created back to us; handling it here would invalidateAll
    // and re-hydrate the WHOLE dashboard — undoing the targeted update and
    // flashing every widget. Skip while busy; once the refine lands, store.layout
    // matches head and the equality guard below makes this a no-op anyway.
    if (this.store.busy.get()) return;
    try {
      const res = await client.getDashboard(this.dashboardId);
      // Order-insensitive: the reloaded head comes from Postgres jsonb with keys
      // reordered vs the layout we already hold (set from a mutation's response),
      // so a plain JSON.stringify compare always differs and would re-hydrate the
      // whole dashboard needlessly. Skip when it's really our own current head.
      if (deepEqual(res.layout, this.store.layout.get())) return;
      this.store.layout.set(res.layout);
      this.hydration.invalidateAll();
      await this.store.refreshCheckpoints(this.dashboardId);
    } catch {
      /* transient — the next event or a manual reload recovers */
    }
  }

  private async load(): Promise<void> {
    try {
      const res = await client.getDashboard(this.dashboardId);
      this.dashTitle = res.meta.title;
      this.accessLevel = res.access;
      this.published = res.meta.published;
      this.unpublishedChanges = res.meta.hasUnpublishedChanges;
      this.totalTokens = res.meta.totalTokens ?? { input: 0, output: 0 };
      this.store.layout.set(res.layout);
      await this.store.refreshCheckpoints(this.dashboardId);
      void this.loadComments();
      if (this.canEdit) void this.loadAuthoring();

      // Restore the durable conversation (A2UI chat surface) — survives reloads.
      const { messages } = await client.getChat(this.dashboardId);
      this.store.seedChat(messages);
      // …and the durable agent-answer panels (A2UI agent surface), likewise.
      const { surface } = await client.getAgentSurface(this.dashboardId);
      this.store.setAgentSurface(surface);
      if (messages.length === 0) {
        this.store.addChat({
          author: "agent",
          text: `Loaded "${res.meta.title}" from its saved blueprint — no LLM involved, live data only.`,
        });
      }
      // Seed hydration data handed over from the generation hop, if any.
      const seedRaw = sessionStorage.getItem(`genui.seed.${this.dashboardId}`);
      if (seedRaw !== null) {
        sessionStorage.removeItem(`genui.seed.${this.dashboardId}`);
        this.hydration.seed(JSON.parse(seedRaw) as Record<string, CanonicalDataShape>);
      }
      // Proactive discoveries that fired while you were elsewhere.
      void this.replayNotifications();
    } catch {
      this.notFound = true;
    }
  }

  /** Surface unread capability/repair notifications into the chat — proactive
   * discoveries that fired while you were elsewhere — then mark them read. */
  private async replayNotifications(): Promise<void> {
    try {
      const { notifications } = await client.listNotifications();
      const unread = notifications.filter((n) => !n.read);
      if (unread.length === 0) return;
      this.store.replayNotifications(unread);
      await client.markNotificationsRead();
    } catch {
      /* ignore */
    }
  }

  private async loadComments(): Promise<void> {
    try {
      const { comments } = await client.listComments(this.dashboardId);
      this.comments = comments;
    } catch {
      /* no access */
    }
  }

  private async loadAuthoring(): Promise<void> {
    try {
      const view = await client.authoring(this.dashboardId);
      this.authoringView = view;
      this.bindings = new Map(view.components.map((b) => [b.componentId, b]));
      this.catalog = view.catalog;
    } catch {
      /* not editable */
    }
  }

  private commentCounts(): Map<string, number> {
    const m = new Map<string, number>();
    for (const c of this.comments) {
      if (c.componentId && !c.resolved) m.set(c.componentId, (m.get(c.componentId) ?? 0) + 1);
    }
    return m;
  }

  private async publishToggle(): Promise<void> {
    try {
      if (this.published) {
        await client.unpublish(this.dashboardId);
        this.published = false;
        showToast(t("Unpublished"));
      } else {
        await client.publish(this.dashboardId);
        this.published = true;
        this.unpublishedChanges = false;
        showToast(t("Published — this version is now live for end-users"));
      }
      await this.store.refreshCheckpoints(this.dashboardId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  private async onRemap(
    e: CustomEvent<{
      componentId: string;
      tool: string;
      params: Record<string, unknown>;
      done: () => void;
    }>
  ): Promise<void> {
    const { componentId, tool, params, done } = e.detail;
    try {
      const res = await client.remap(this.dashboardId, componentId, { tool, params });
      this.store.layout.set(res.layout);
      this.hydration.invalidateAll();
      this.hydration.seed(res.data as Record<string, CanonicalDataShape>);
      await Promise.all([this.store.refreshCheckpoints(this.dashboardId), this.loadAuthoring()]);
      showToast(t("Repointed to {tool}", { tool }));
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      done();
    }
  }

  private async onAddComment(
    e: CustomEvent<{ componentId: string | null; body: string }>
  ): Promise<void> {
    await client.addComment(this.dashboardId, e.detail.componentId, e.detail.body);
    await this.loadComments();
  }
  private async onResolveComment(e: CustomEvent<{ id: string; resolved: boolean }>): Promise<void> {
    await client.resolveComment(this.dashboardId, e.detail.id, e.detail.resolved);
    await this.loadComments();
  }
  private async onDeleteComment(e: CustomEvent<string>): Promise<void> {
    await client.deleteComment(this.dashboardId, e.detail);
    await this.loadComments();
  }

  /** Preview a historical checkpoint (or null for latest), hydrating THAT
   * checkpoint's manifest so its widgets show real data, not a skeleton. */
  private viewCheckpoint(ckpt: CheckpointDetail | null): void {
    this.store.viewingCheckpoint.set(ckpt);
    this.historyHydration = ckpt
      ? new HydrationController(
          (req) => client.hydrate(req),
          this.dashboardId,
          this.guestShareToken || undefined,
          ckpt.id
        )
      : null;
  }

  /** Cumulative token badge; the tooltip breaks it into in/out + the last refine. */
  private renderTokenBadge() {
    const total = this.totalTokens.input + this.totalTokens.output;
    if (total === 0) return nothing;
    const last = this.lastRefineTokens;
    const lastTotal = last ? last.input + last.output : 0;
    const title =
      last && lastTotal > 0
        ? t("{input, number} in · {output, number} out · last refine +{delta, number}", {
            input: this.totalTokens.input,
            output: this.totalTokens.output,
            delta: lastTotal,
          })
        : t("{input, number} in · {output, number} out", {
            input: this.totalTokens.input,
            output: this.totalTokens.output,
          });
    return html`<span class="tokens" title=${title}>
      🔢 ${formatTokens(total)}${last && lastTotal > 0 ? html` <span class="delta">+${formatTokens(lastTotal)}</span>` : nothing}
    </span>`;
  }

  render() {
    if (this.notFound)
      return html`<div class="missing">${t("Dashboard not found, or you don't have access.")}</div>`;
    const viewing = this.store?.viewingCheckpoint.get() ?? null;
    const layout = viewing?.layout ?? this.store?.layout.get() ?? null;
    const checkpoints = this.store?.checkpoints.get() ?? [];

    return html`
      <div class="topbar">
        ${this.guestShareToken ? html`<span class="guest">${t("co-authoring a shared draft")}</span>` : nothing}
        <input
          class="title-input"
          aria-label=${t("Dashboard title")}
          .value=${this.dashTitle}
          ?disabled=${!this.canEdit}
          @change=${(e: Event) => this.rename((e.target as HTMLInputElement).value)}
        />
        <div class="seg">
          <button class=${this.mode === "preview" ? "active" : ""} @click=${() => (this.mode = "preview")}>${t("Preview")}</button>
          ${this.canEdit ? html`<button class=${this.mode === "edit" ? "active" : ""} @click=${() => (this.mode = "edit")}>${t("Edit")}</button>` : nothing}
        </div>
        ${
          layout?.timeRange && !viewing
            ? html`<gx-time-range-picker
              .value=${this.selectedRange ?? layout.timeRange}
              @time-range-change=${(e: CustomEvent<TimeRange>) => this.onTimeRange(e.detail)}
            ></gx-time-range-picker>`
            : nothing
        }
        <span class="spacer"></span>
        ${this.renderTokenBadge()}
        <button class="btn ${this.commentsOpen ? "on" : ""}" @click=${() => (this.commentsOpen = !this.commentsOpen)}>
          💬 ${this.comments.filter((c) => !c.resolved).length || ""}
        </button>
        <button class="btn" @click=${() => (this.historyOpen = !this.historyOpen)}>⏱ ${t("History")}</button>
        ${
          this.canEdit
            ? html`<button class="btn" @click=${() => {
                this.planOpen = true;
                void this.loadAuthoring();
              }}>⚡ ${t("Plan")}</button>`
            : nothing
        }
        ${
          this.canEdit
            ? html`<div class="menu">
              <button class="btn" @click=${() => (this.menuOpen = !this.menuOpen)}>${t("Author ▾")}</button>
              ${
                this.menuOpen
                  ? html`<div class="dropdown" @click=${() => (this.menuOpen = false)}>
                    <div class="hint">
                      ${t("Edit mode → click a widget's ⚙ → Data source to repoint it (no code).")}
                    </div>
                    <button @click=${() => (this.experimentsOpen = true)}>${t("A/B test this dashboard")}</button>
                    <button @click=${() => (this.codegenOpen = true)}>${t("Generate frontend code…")}</button>
                    <button @click=${() => (this.componentsOpen = true)}>${t("Manage components…")}</button>
                  </div>`
                  : nothing
              }
            </div>`
            : nothing
        }
        ${
          this.isOwner
            ? html`<button class="btn ${this.published ? "published" : ""}" @click=${() => this.publishToggle()}>
                ${
                  this.published
                    ? this.unpublishedChanges
                      ? t("Publish changes")
                      : t("Published ✓")
                    : t("Publish")
                }
              </button>
              <button class="btn primary" @click=${() => (this.shareOpen = true)}>${t("Share")}</button>`
            : nothing
        }
      </div>
      <div class="body">
        <chat-panel
          .entries=${this.store?.chat.get() ?? []}
          .agentPanels=${this.store?.agentPanels.get() ?? []}
          .busy=${this.store?.busy.get() ?? false}
          .autofocusInput=${this.autofocusRefine}
          .contextTitle=${this.refineContext ? messageOf(layout?.components.find((c) => c.id === this.refineContext)?.title ?? "") || null : null}
          @refine=${(e: CustomEvent<{ prompt: string }>) => this.refine(e.detail.prompt)}
          @ask=${(e: CustomEvent<{ question: string }>) => this.ask(e.detail.question)}
          @gate-respond=${(
            e: CustomEvent<{
              executionId: string;
              cancel?: boolean;
              values?: Record<string, unknown>;
            }>
          ) =>
            this.respondGate(e.detail.executionId, {
              ...(e.detail.cancel !== undefined && { cancel: e.detail.cancel }),
              ...(e.detail.values !== undefined && { values: e.detail.values }),
            })}
          @clear-context=${() => (this.refineContext = null)}
        ></chat-panel>
        <div class="canvas-col">
          ${
            viewing
              ? html`<div class="banner">
                ${t("Viewing v{seq} of {total} — read-only", {
                  seq: viewing.seq,
                  total: checkpoints.length - 1,
                })}
                ${this.canEdit ? html`<button @click=${() => this.restore(viewing)}>${t("Restore this version")}</button>` : nothing}
                ${
                  // A fork copies the providers into a dashboard you own: edit rights only
                  // (the server answers a viewer's fork with 403).
                  this.canEdit
                    ? html`<button @click=${() => this.fork(viewing)}>${t("Fork from here")}</button>`
                    : nothing
                }
                <button @click=${() => this.viewCheckpoint(null)}>${t("Back to latest")}</button>
              </div>`
              : nothing
          }
          <canvas-grid
            .layout=${layout}
            .hydration=${viewing ? this.historyHydration : this.hydration}
            .frozenData=${null}
            .editMode=${this.mode === "edit" && !viewing && this.canEdit}
            .bindings=${this.bindings}
            .catalog=${this.catalog}
            .commentCounts=${this.commentCounts()}
            .commentsMode=${this.commentsOpen}
            .selectedComponent=${this.refineContext}
            .hostTimeRange=${true}
            @select-widget=${(e: CustomEvent<string>) => (this.refineContext = e.detail)}
            @layout-op=${(e: CustomEvent<LayoutOp>) => this.applyOp(e.detail)}
            @remap=${(e: CustomEvent<{ componentId: string; tool: string; params: Record<string, unknown>; done: () => void }>) => this.onRemap(e)}
            @remap-error=${(e: CustomEvent<string>) => showToast(e.detail, true)}
            @open-comments=${(e: CustomEvent<string>) => {
              this.commentsOpen = true;
              this.focusedComponent = e.detail;
            }}
            @ab-test-widget=${(e: CustomEvent<string>) => this.openAbTest(e.detail)}
            @form-submit=${(
              e: CustomEvent<{ promptTemplate: string; values: Record<string, unknown> }>
            ) => this.submitFormWidget(e.detail.promptTemplate, e.detail.values)}
            @controls-change=${(e: CustomEvent<{ params: Record<string, FilterValue> }>) =>
              this.onControlsChange(e.detail.params)}
          ></canvas-grid>
          ${
            this.historyOpen
              ? html`<history-drawer
                .checkpoints=${checkpoints}
                .viewing=${viewing}
                @select-checkpoint=${(e: CustomEvent<CheckpointDetail | null>) =>
                  this.viewCheckpoint(e.detail)}
              ></history-drawer>`
              : nothing
          }
        </div>
        ${
          this.commentsOpen
            ? html`<comments-panel
              .comments=${this.comments}
              .components=${layout?.components ?? []}
              .focusedComponent=${this.focusedComponent}
              @add-comment=${(e: CustomEvent<{ componentId: string | null; body: string }>) => this.onAddComment(e)}
              @resolve-comment=${(e: CustomEvent<{ id: string; resolved: boolean }>) => this.onResolveComment(e)}
              @delete-comment=${(e: CustomEvent<string>) => this.onDeleteComment(e)}
              @focus-widget=${(e: CustomEvent<string | null>) => (this.focusedComponent = e.detail)}
              @close=${() => (this.commentsOpen = false)}
            ></comments-panel>`
            : nothing
        }
      </div>
      ${
        this.shareOpen
          ? html`<share-dialog .dashboardId=${this.dashboardId} @close=${() => (this.shareOpen = false)}></share-dialog>`
          : nothing
      }
      ${
        this.componentsOpen
          ? html`<components-dialog @close=${() => (this.componentsOpen = false)}></components-dialog>`
          : nothing
      }
      ${
        this.codegenOpen
          ? html`<codegen-dialog .dashboardId=${this.dashboardId} @close=${() => (this.codegenOpen = false)}></codegen-dialog>`
          : nothing
      }
      ${
        this.experimentsOpen
          ? html`<experiment-dialog .dashboardId=${this.dashboardId} .checkpoints=${checkpoints} @close=${() => (this.experimentsOpen = false)}></experiment-dialog>`
          : nothing
      }
      ${
        this.planOpen
          ? html`<execution-plan-panel .view=${this.authoringView} @close=${() => (this.planOpen = false)}></execution-plan-panel>`
          : nothing
      }
      ${
        this.abTestComponent && this.bindings.get(this.abTestComponent)
          ? html`<widget-experiment-dialog
            .dashboardId=${this.dashboardId}
            .binding=${this.bindings.get(this.abTestComponent)}
            .catalog=${this.catalog}
            @close=${() => (this.abTestComponent = null)}
          ></widget-experiment-dialog>`
          : nothing
      }
    `;
  }

  private openAbTest(componentId: string): void {
    // Ensure we have the developer binding for the widget before opening.
    if (this.bindings.has(componentId)) {
      this.abTestComponent = componentId;
    } else {
      void this.loadAuthoring().then(() => (this.abTestComponent = componentId));
    }
  }

  private async refine(prompt: string): Promise<void> {
    if (this.store.busy.get()) return;
    const context = this.refineContext;
    // Deterministic sub-widget edit (hide/show a table column or chart series): a
    // config-only projection over already-hydrated data — apply it instantly (no
    // LLM, no re-fetch) instead of a full refine. Falls through to the LLM when
    // it isn't a confident, unambiguous match.
    try {
      if (await this.tryLocalSubWidgetEdit(prompt, context)) {
        this.refineContext = null;
        return;
      }
    } catch (err) {
      // The optimistic edit was reconciled by the store; say why it did not stick.
      this.refineContext = null;
      showToast(writeErrorText(err), true);
      return;
    }
    this.refineContext = null; // consumed
    this.store.busy.set(true);
    this.store.replaceProgress(t("Thinking"));
    // Chat is server-authoritative: the server posts the user's message + the
    // agent's reply and broadcasts both to every surface (this tab included),
    // deduped by id — so we don't echo locally.
    try {
      const res = await client.refine(
        this.dashboardId,
        prompt,
        `req_${Date.now()}`,
        context ?? undefined
      );
      this.store.clearProgress();
      this.store.layout.set(res.layout);
      // Surface this refine's token cost + the updated running total.
      if (res.totalTokens) this.totalTokens = res.totalTokens;
      this.lastRefineTokens = res.tokens ?? null;
      // Targeted update: seed the fresh data straight to "ready" (no invalidate →
      // no dashboard-wide skeleton flash). seed() skips handles whose data is
      // unchanged, so only the edited widget(s) actually re-render. A deterministic
      // layout-only edit keeps its data entirely (dataUnchanged).
      if (!res.dataUnchanged && res.data) {
        this.hydration.seed(res.data as Record<string, CanonicalDataShape>);
      }
      await this.store.refreshCheckpoints(this.dashboardId);
    } catch (err) {
      this.store.clearProgress();
      this.store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.store.busy.set(false);
    }
  }

  /**
   * A deterministic, LLM-free sub-widget display edit: hide/show a table column or
   * a chart series. Matches the instruction against the widget's ACTUAL field
   * names (from its hydrated data); on a confident, unambiguous single match it
   * applies a config-only projection via the server /edit path — instant
   * (optimistic), no re-fetch, works when the model is down, and the server records
   * + broadcasts the chat. Returns false (→ fall back to the LLM refine) whenever
   * it isn't sure: no target widget, data not ready, or no/ambiguous match.
   */
  private async tryLocalSubWidgetEdit(prompt: string, contextId: string | null): Promise<boolean> {
    const layout = this.store.layout.get();
    if (!layout) return false;
    // A clicked widget scopes the edit; otherwise consider every data widget but
    // only act when EXACTLY ONE matches confidently (else it's ambiguous → LLM).
    const projectable = layout.components.filter((c) => c.opaqueHandle !== undefined);
    const candidates = contextId ? projectable.filter((c) => c.id === contextId) : projectable;
    const matches: { comp: UIComponent; config: Record<string, unknown>; summary: string }[] = [];
    for (const comp of candidates) {
      const state = this.hydration.stateFor(comp.opaqueHandle as string).get();
      if (state.status !== "ready") continue;
      const proj = trySubWidgetProjection(prompt, state.data, comp.config);
      if (proj) matches.push({ comp, ...proj });
    }
    if (matches.length !== 1) return false;
    const { comp, config, summary } = matches[0];
    await this.store.applyDisplayEdit(
      this.dashboardId,
      prompt,
      { op: "configure", componentId: comp.id, config },
      summary
    );
    return true;
  }

  /** Ask the data-analyst agent — the server posts an approval gate to the chat. */
  private async ask(question: string): Promise<void> {
    if (question.trim().length === 0 || this.store.busy.get()) return;
    this.store.busy.set(true);
    try {
      await client.ask(this.dashboardId, question);
      const { messages } = await client.getChat(this.dashboardId); // shows the gate
      this.store.seedChat(messages);
    } catch (err) {
      this.store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.store.busy.set(false);
    }
  }

  /** Approve/reject a parked gate; on approve the agent runs and posts its answer. */
  private async respondGate(
    executionId: string,
    payload: { cancel?: boolean; values?: Record<string, unknown> }
  ): Promise<void> {
    if (this.store.busy.get()) return;
    this.store.busy.set(true);
    if (payload.cancel !== true) this.store.replaceProgress(t("Running the analyst"));
    try {
      const res = await client.respondGate(this.dashboardId, executionId, payload);
      // Server-authoritative validation rejected the values: the gate is still
      // parked. Surface the per-field errors and keep the form up to correct.
      if (res.status === "invalid") {
        this.store.clearProgress();
        showToast(
          res.errors?.map((e) => `${e.field}: ${e.message}`).join("; ") ?? t("Invalid input"),
          true
        );
        return;
      }
      // The server appended the resolution + the agent's answer to the durable chat.
      const { messages } = await client.getChat(this.dashboardId);
      this.store.clearProgress();
      this.store.seedChat(messages);
    } catch (err) {
      this.store.clearProgress();
      this.store.addChat({
        author: "system",
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.store.busy.set(false);
    }
  }

  private async applyOp(op: LayoutOp): Promise<void> {
    // These become the checkpoint's durable label, stored server-side and read back
    // by every collaborator — so they stay English on the wire and are translated
    // where they are displayed (history-drawer). msg() puts them in the catalogue.
    const labels: Record<LayoutOp["op"], string> = {
      move: msg("Moved a widget"),
      resize: msg("Resized a widget"),
      configure: msg("Configured a widget"),
      remove: msg("Removed a widget"),
    };
    try {
      await this.store.applyOps(this.dashboardId, [op], labels[op.op]);
    } catch (err) {
      showToast(writeErrorText(err), true);
    }
  }

  private async restore(ckpt: CheckpointDetail): Promise<void> {
    const res = await client.restoreCheckpoint(this.dashboardId, ckpt.id);
    this.viewCheckpoint(null);
    this.store.layout.set(res.layout);
    this.hydration.invalidateAll();
    await this.store.refreshCheckpoints(this.dashboardId);
    showToast(t("Restored v{seq} as a new checkpoint", { seq: ckpt.seq }));
  }

  private async fork(ckpt: CheckpointDetail): Promise<void> {
    const res = await client.forkCheckpoint(this.dashboardId, ckpt.id);
    showToast(t("Forked — you're now on the copy"));
    go(`/d/${res.dashboardId}`);
  }

  /** A form output component was submitted: generate a dashboard from the values
   * and navigate to it. */
  private async submitFormWidget(
    promptTemplate: string,
    values: Record<string, unknown>
  ): Promise<void> {
    showToast(t("Generating your dashboard…"));
    try {
      const res = await client.submitForm(promptTemplate, values, `req_${Date.now()}`);
      go(`/d/${res.dashboardId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  private async rename(title: string): Promise<void> {
    this.dashTitle = title;
    await client.renameDashboard(this.dashboardId, title);
  }

  /** Picker changed → set the window and re-hydrate every time-bound widget.
   * Data-only: no LLM, no checkpoint. The canvas re-requests each handle and the
   * controller sends the window as a token override. */
  private onTimeRange(range: TimeRange): void {
    this.selectedRange = range;
    this.hydration.setTimeRange(range);
  }

  /** A control panel was submitted → apply its filters and re-hydrate every widget
   * that declares those params, in place. Data-only: no LLM, no checkpoint. */
  private onControlsChange(params: Record<string, FilterValue>): void {
    this.hydration.setParams(params);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "studio-page": StudioPage;
  }
}
