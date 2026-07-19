import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { DashboardSummary } from "@genui/shared";
import { go } from "../router.js";
import { client, session, showToast } from "../state.js";
import { watch } from "../lib/signal-controller.js";

const EXAMPLE_PROMPTS = [
  "Show me sales trends vs inventory levels over the last week",
  "Which products are at risk of stockout?",
  "Revenue by region this month, and why is EMEA down?",
];

const GENERATION_STAGES = ["Understanding intent", "Composing layout", "Wiring data sources"];

@customElement("home-page")
export class HomePage extends LitElement {
  @state() private dashboards: DashboardSummary[] = [];
  @state() private generating = false;
  @state() private stage = "";
  @state() private prompt = "";

  static styles = css`
    :host {
      display: block;
      flex: 1;
      overflow-y: auto;
      padding: 48px 24px;
    }
    .hero {
      max-width: 720px;
      margin: 0 auto 40px;
      text-align: center;
    }
    h1 {
      font-size: 28px;
      letter-spacing: -0.03em;
      margin-bottom: 8px;
    }
    h1 .spark {
      color: var(--gx-accent);
    }
    .sub {
      color: var(--gx-text-dim);
      margin-bottom: 26px;
      font-size: 14px;
    }
    .promptbox {
      display: flex;
      gap: 10px;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: 14px;
      padding: 10px;
      transition: border-color 0.15s;
    }
    .promptbox:focus-within {
      border-color: var(--gx-accent);
      box-shadow: 0 0 0 3px var(--gx-accent-soft);
    }
    textarea {
      flex: 1;
      background: none;
      border: none;
      outline: none;
      color: var(--gx-text);
      font: inherit;
      resize: none;
      padding: 8px;
      min-height: 44px;
    }
    .gen-btn {
      align-self: flex-end;
      background: var(--gx-accent);
      color: white;
      border: none;
      border-radius: 10px;
      padding: 10px 20px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    .gen-btn:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .chips {
      display: flex;
      gap: 8px;
      justify-content: center;
      flex-wrap: wrap;
      margin-top: 16px;
    }
    .chip {
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      border-radius: 999px;
      padding: 7px 14px;
      font-size: 12px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .chip:hover {
      color: var(--gx-text);
      border-color: var(--gx-accent);
    }
    .stage {
      margin-top: 18px;
      color: var(--gx-accent);
      font-size: 13px;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--gx-accent);
      animation: pulse 1s ease-in-out infinite;
    }
    @keyframes pulse {
      50% {
        opacity: 0.25;
      }
    }
    .gallery {
      max-width: 1100px;
      margin: 0 auto;
    }
    .gallery h2 {
      font-size: 13px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--gx-text-dim);
      margin-bottom: 14px;
    }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
      gap: 14px;
    }
    .card {
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: var(--gx-radius);
      padding: 16px;
      cursor: pointer;
      transition: border-color 0.15s, transform 0.15s;
      position: relative;
    }
    .card:hover {
      border-color: var(--gx-accent);
      transform: translateY(-1px);
    }
    .card .title {
      font-weight: 600;
      margin-bottom: 6px;
      padding-right: 40px;
    }
    .card .meta {
      font-size: 11px;
      color: var(--gx-text-dim);
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .badge {
      border-radius: 999px;
      padding: 1px 8px;
      font-size: 10px;
      font-weight: 600;
    }
    .badge.saved {
      background: rgba(74, 222, 128, 0.12);
      color: #4ade80;
    }
    .badge.draft {
      background: rgba(251, 191, 36, 0.12);
      color: #fbbf24;
    }
    .del {
      position: absolute;
      top: 10px;
      right: 10px;
      background: none;
      border: none;
      color: var(--gx-text-dim);
      cursor: pointer;
      font-size: 14px;
      border-radius: 6px;
      padding: 2px 6px;
    }
    .del:hover {
      color: #f87171;
      background: rgba(248, 113, 113, 0.1);
    }
    .empty {
      color: var(--gx-text-dim);
      text-align: center;
      padding: 30px;
      font-size: 13px;
    }
  `;

  constructor() {
    super();
    watch(this, session);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.refresh();
    client.onEvent((e) => {
      if (e.kind === "generation_progress" && this.generating) this.stage = e.stage;
    });
  }

  private async refresh(): Promise<void> {
    try {
      const res = await client.listDashboards();
      this.dashboards = res.dashboards;
    } catch {
      /* not logged in yet */
    }
  }

  render() {
    return html`
      <div class="hero">
        <h1><span class="spark">✦</span> What do you want to see?</h1>
        <div class="sub">
          Describe it — the agent parses your intent, wires live data through MCP tools, and
          renders a dashboard you can refine, share, and fork.
        </div>
        <div class="promptbox">
          <textarea
            placeholder="e.g. Show me sales trends vs inventory levels over the last week"
            .value=${this.prompt}
            ?disabled=${this.generating}
            @input=${(e: Event) => (this.prompt = (e.target as HTMLTextAreaElement).value)}
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void this.generate();
              }
            }}
          ></textarea>
          <button class="gen-btn" ?disabled=${this.generating || this.prompt.trim().length === 0} @click=${() => this.generate()}>
            ${this.generating ? "Generating…" : "Generate"}
          </button>
        </div>
        ${this.generating
          ? html`<div class="stage"><span class="dot"></span>${this.stage || GENERATION_STAGES[0]}…</div>`
          : html`<div class="chips">
              ${EXAMPLE_PROMPTS.map(
                (p) => html`<span class="chip" @click=${() => { this.prompt = p; void this.generate(); }}>${p}</span>`
              )}
            </div>`}
      </div>

      <div class="gallery">
        <h2>Your workspaces</h2>
        ${this.dashboards.length === 0
          ? html`<div class="empty">Nothing yet — generate your first dashboard above.</div>`
          : html`<div class="cards">
              ${this.dashboards.map(
                (d) => html`
                  <div class="card" @click=${() => go(`/d/${d.id}`)}>
                    <div class="title">${d.title}</div>
                    <div class="meta">
                      <span class="badge ${d.status}">${d.status === "saved" ? "Saved" : "Draft"}</span>
                      <span>v${d.checkpointCount}</span>
                      <span>${new Date(d.updatedAt).toLocaleDateString()}</span>
                    </div>
                    <button
                      class="del"
                      title="Delete"
                      @click=${(e: Event) => {
                        e.stopPropagation();
                        void this.removeDashboard(d.id);
                      }}
                    >
                      ✕
                    </button>
                  </div>
                `
              )}
            </div>`}
      </div>
    `;
  }

  private async generate(): Promise<void> {
    const prompt = this.prompt.trim();
    if (prompt.length === 0 || this.generating) return;
    this.generating = true;
    this.stage = GENERATION_STAGES[0];
    try {
      const requestId = `req_${Date.now()}`;
      const res = await client.generate(prompt, requestId);
      // Hand the seed data to the studio via sessionStorage (survives the route hop).
      sessionStorage.setItem(`genui.seed.${res.dashboardId}`, JSON.stringify(res.data ?? {}));
      sessionStorage.setItem(`genui.summary.${res.dashboardId}`, res.agentSummary);
      sessionStorage.setItem(`genui.prompt.${res.dashboardId}`, prompt);
      go(`/d/${res.dashboardId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.generating = false;
    }
  }

  private async removeDashboard(id: string): Promise<void> {
    await client.deleteDashboard(id);
    await this.refresh();
  }
}
