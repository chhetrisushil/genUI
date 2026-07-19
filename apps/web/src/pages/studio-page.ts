import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { CanonicalDataShape, CheckpointDetail, LayoutOp } from "@genui/shared";
import { DashboardStore, HydrationController } from "@genui/ui-sdk";
import { watch } from "../lib/signal-controller.js";
import { go } from "../router.js";
import { client, session, showToast } from "../state.js";
import "../studio/canvas-grid.js";
import "../studio/chat-panel.js";
import "../studio/history-drawer.js";
import "../studio/share-dialog.js";

type Mode = "preview" | "edit";

@customElement("studio-page")
export class StudioPage extends LitElement {
  @property() dashboardId = "";
  @property({ type: Boolean }) autofocusRefine = false;
  @state() private mode: Mode = "preview";
  @state() private dashTitle = "";
  @state() private shareOpen = false;
  @state() private historyOpen = true;
  @state() private notFound = false;

  private store!: DashboardStore;
  private hydration!: HydrationController;
  private unsubEvents?: () => void;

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
    this.hydration = new HydrationController((req) => client.hydrate(req), this.dashboardId);
    this.store = new DashboardStore(client, this.hydration);
    watch(
      this,
      this.store.layout,
      this.store.chat,
      this.store.checkpoints,
      this.store.busy,
      this.store.viewingCheckpoint,
      session
    );
    this.unsubEvents = client.onEvent((e) => this.store.handleServerEvent(e));
    void this.load();
  }

  disconnectedCallback(): void {
    this.unsubEvents?.();
    super.disconnectedCallback();
  }

  private async load(): Promise<void> {
    try {
      const res = await client.getDashboard(this.dashboardId);
      this.dashTitle = res.meta.title;
      this.store.layout.set(res.layout);
      await this.store.refreshCheckpoints(this.dashboardId);

      // Seed data + summary handed over from the generation hop, if any.
      const seedRaw = sessionStorage.getItem(`genui.seed.${this.dashboardId}`);
      if (seedRaw !== null) {
        sessionStorage.removeItem(`genui.seed.${this.dashboardId}`);
        this.hydration.seed(JSON.parse(seedRaw) as Record<string, CanonicalDataShape>);
      }
      const prompt = sessionStorage.getItem(`genui.prompt.${this.dashboardId}`);
      if (prompt !== null) {
        sessionStorage.removeItem(`genui.prompt.${this.dashboardId}`);
        this.store.addChat({ author: "user", text: prompt });
      }
      const summary = sessionStorage.getItem(`genui.summary.${this.dashboardId}`);
      if (summary !== null) {
        sessionStorage.removeItem(`genui.summary.${this.dashboardId}`);
        this.store.addChat({ author: "agent", text: summary });
      } else if (this.store.chat.get().length === 0) {
        this.store.addChat({
          author: "agent",
          text: `Loaded "${res.meta.title}" from its saved blueprint — no LLM involved, live data only.`,
        });
      }
    } catch {
      this.notFound = true;
    }
  }

  render() {
    if (this.notFound) return html`<div class="missing">Dashboard not found.</div>`;
    const viewing = this.store?.viewingCheckpoint.get() ?? null;
    const layout = viewing?.layout ?? this.store?.layout.get() ?? null;
    const checkpoints = this.store?.checkpoints.get() ?? [];

    return html`
      <div class="topbar">
        <input
          class="title-input"
          .value=${this.dashTitle}
          @change=${(e: Event) => this.rename((e.target as HTMLInputElement).value)}
        />
        <div class="seg">
          <button class=${this.mode === "preview" ? "active" : ""} @click=${() => (this.mode = "preview")}>
            Preview
          </button>
          <button class=${this.mode === "edit" ? "active" : ""} @click=${() => (this.mode = "edit")}>
            Edit
          </button>
        </div>
        <span class="spacer"></span>
        <button class="btn" @click=${() => (this.historyOpen = !this.historyOpen)}>
          ⏱ History
        </button>
        <button class="btn primary" @click=${() => (this.shareOpen = true)}>Share</button>
      </div>
      <div class="body">
        <chat-panel
          .entries=${this.store?.chat.get() ?? []}
          .busy=${this.store?.busy.get() ?? false}
          .autofocusInput=${this.autofocusRefine}
          @refine=${(e: CustomEvent<{ prompt: string }>) => this.refine(e.detail.prompt)}
        ></chat-panel>
        <div class="canvas-col">
          ${viewing
            ? html`<div class="banner">
                Viewing v${viewing.seq} of ${checkpoints.length - 1} — read-only
                <button @click=${() => this.restore(viewing)}>Restore this version</button>
                <button @click=${() => this.fork(viewing)}>Fork from here</button>
                <button @click=${() => this.store.viewingCheckpoint.set(null)}>Back to latest</button>
              </div>`
            : nothing}
          <canvas-grid
            .layout=${layout}
            .hydration=${viewing ? null : this.hydration}
            .frozenData=${null}
            .editMode=${this.mode === "edit" && !viewing}
            @layout-op=${(e: CustomEvent<LayoutOp>) => this.applyOp(e.detail)}
          ></canvas-grid>
          ${this.historyOpen
            ? html`<history-drawer
                .checkpoints=${checkpoints}
                .viewing=${viewing}
                @select-checkpoint=${(e: CustomEvent<CheckpointDetail | null>) =>
                  this.store.viewingCheckpoint.set(e.detail)}
              ></history-drawer>`
            : nothing}
        </div>
      </div>
      ${this.shareOpen
        ? html`<share-dialog .dashboardId=${this.dashboardId} @close=${() => (this.shareOpen = false)}></share-dialog>`
        : nothing}
    `;
  }

  private async refine(prompt: string): Promise<void> {
    if (this.store.busy.get()) return;
    this.store.addChat({ author: "user", text: prompt });
    this.store.busy.set(true);
    this.store.replaceProgress("Thinking");
    try {
      const res = await client.refine(this.dashboardId, prompt, `req_${Date.now()}`);
      this.store.clearProgress();
      this.store.layout.set(res.layout);
      this.hydration.invalidateAll();
      if (res.data) this.hydration.seed(res.data as Record<string, CanonicalDataShape>);
      this.store.addChat({ author: "agent", text: res.agentSummary });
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

  private async applyOp(op: LayoutOp): Promise<void> {
    const labels: Record<LayoutOp["op"], string> = {
      move: "Moved a widget",
      resize: "Resized a widget",
      configure: "Configured a widget",
      remove: "Removed a widget",
    };
    try {
      await this.store.applyOps(this.dashboardId, [op], labels[op.op]);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  private async restore(ckpt: CheckpointDetail): Promise<void> {
    const res = await client.restoreCheckpoint(this.dashboardId, ckpt.id);
    this.store.viewingCheckpoint.set(null);
    this.store.layout.set(res.layout);
    this.hydration.invalidateAll();
    await this.store.refreshCheckpoints(this.dashboardId);
    showToast(`Restored v${ckpt.seq} as a new checkpoint`);
  }

  private async fork(ckpt: CheckpointDetail): Promise<void> {
    const res = await client.forkCheckpoint(this.dashboardId, ckpt.id);
    showToast("Forked — you're now on the copy");
    go(`/d/${res.dashboardId}`);
  }

  private async rename(title: string): Promise<void> {
    this.dashTitle = title;
    await client.renameDashboard(this.dashboardId, title);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "studio-page": StudioPage;
  }
}
