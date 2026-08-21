import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { DashboardSummary } from "@genui/shared";
import { formatTokens } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { watch } from "../lib/signal-controller.js";
import { go } from "../router.js";
import { client, session, showToast } from "../state.js";

// Evaluated per render rather than once at module load: t() has to run after the
// locale is active, and again after the user switches it.
const examplePrompts = (): string[] => [
  t("Show me sales trends vs inventory levels over the last week"),
  t("Which products are at risk of stockout?"),
  t("Revenue by region this month, and why is EMEA down?"),
];

/** The first stage, shown until the server pushes a real one. */
const firstStage = (): string => t("Understanding intent");

// Deliberately NOT translated: this is sample input for the agent, not UI copy. It
// is dropped into the textarea for the user to edit, and the generation pipeline
// reasons about it in English.
const SAMPLE_PRD = `# PRD: Regional Sales War Room

## Goal
Give regional sales leads a single screen to run their weekly business review.

## Requirements
- Headline gross revenue for the last 7 days, with the % change vs the prior week.
- The daily revenue trend over the last 4 weeks.
- Revenue split by region so leads can see where growth is coming from.
- A ranked table of the top-selling products this week.
- A callout when any top seller is at risk of stocking out.`;

@customElement("home-page")
export class HomePage extends LitElement {
  /** When set, authoring a page FOR this target application: generation is grounded
   * on its brand guide and the new page is created already attached to it. */
  @property() applicationId = "";
  @state() private dashboards: DashboardSummary[] = [];
  @state() private appName = "";
  @state() private generating = false;
  @state() private stage = "";
  @state() private prompt = "";
  @state() private mode: "prompt" | "prd" = "prompt";
  @state() private document = "";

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
    .appctx {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      background: var(--gx-accent-soft);
      border: 1px solid var(--gx-accent);
      color: var(--gx-text);
      border-radius: 999px;
      padding: 6px 16px;
      font-size: 12.5px;
      margin-bottom: 20px;
    }
    .appctx .leave {
      color: var(--gx-accent);
      cursor: pointer;
      font-weight: 600;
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
    .promptbox.prd {
      flex-direction: column;
    }
    textarea.doc {
      min-height: 160px;
      font-family: ui-monospace, "SF Mono", Menlo, monospace;
      font-size: 12.5px;
      line-height: 1.5;
    }
    .modes {
      display: flex;
      gap: 6px;
      justify-content: center;
      margin-bottom: 12px;
    }
    .modes button {
      background: none;
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      border-radius: 999px;
      padding: 5px 14px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }
    .modes button.on {
      color: var(--gx-text);
      border-color: var(--gx-accent);
      background: var(--gx-accent-soft);
    }
    .badge.published {
      background: rgba(56, 189, 248, 0.14);
      color: #38bdf8;
    }
    .badge.changes {
      background: rgba(251, 191, 36, 0.14);
      color: #fbbf24;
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
      padding-inline-end: 40px;
    }
    .card .meta {
      font-size: 11px;
      color: var(--gx-text-dim);
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .card .meta .tokens {
      margin-inline-start: auto;
      white-space: nowrap;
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
      inset-inline-end: 10px;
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
    localized(this);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.refresh();
    if (this.applicationId) void this.loadApp();
    client.onEvent((e) => {
      if (e.kind === "generation_progress" && this.generating) this.stage = e.stage;
    });
  }

  private async loadApp(): Promise<void> {
    try {
      this.appName = (await client.getApplication(this.applicationId)).name;
    } catch {
      /* app not found / not owned — fall back to plain authoring */
    }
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
        ${
          this.applicationId
            ? html`<div class="appctx">
                ${t("Authoring a page for")}
                <strong>${this.appName || t("your application")}</strong>
                ${t("— generated on-brand and added to it.")}
                <span class="leave" @click=${() => go(`/console/a/${this.applicationId}`)}
                  >${t("← Back to app")}</span
                >
              </div>`
            : nothing
        }
        <h1><span class="spark">✦</span> ${t("What do you want to see?")}</h1>
        <div class="sub">
          ${t(
            "Describe it — the agent parses your intent, wires live data through MCP tools, and renders a dashboard you can refine, share, and fork."
          )}
        </div>
        <div class="modes">
          <button class=${this.mode === "prompt" ? "on" : ""} @click=${() => (this.mode = "prompt")}>${t("Prompt")}</button>
          <button class=${this.mode === "prd" ? "on" : ""} @click=${() => (this.mode = "prd")}>${t("From a PRD")}</button>
          <button @click=${() => this.openReportForm()}>📋 ${t("Report form")}</button>
          <button @click=${() => this.openWizard()}>🧭 ${t("Report wizard")}</button>
        </div>
        ${
          this.mode === "prompt"
            ? html`<div class="promptbox">
              <textarea
                placeholder=${t("e.g. Show me sales trends vs inventory levels over the last week")}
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
                ${this.generating ? t("Generating…") : t("Generate")}
              </button>
            </div>`
            : html`<div class="promptbox prd">
              <textarea
                class="doc"
                placeholder=${t(
                  "Paste a product requirements document, or drop a .md/.txt file here. The agent grounds the dashboard in the requirements it describes."
                )}
                .value=${this.document}
                ?disabled=${this.generating}
                @input=${(e: Event) => (this.document = (e.target as HTMLTextAreaElement).value)}
                @dragover=${(e: DragEvent) => e.preventDefault()}
                @drop=${(e: DragEvent) => this.onDropFile(e)}
              ></textarea>
              <button class="gen-btn" ?disabled=${this.generating || this.document.trim().length < 20} @click=${() => this.generate()}>
                ${this.generating ? t("Generating…") : t("Generate from PRD")}
              </button>
            </div>`
        }
        ${
          this.generating
            ? // The stage arrives from the server as English text; it is msg()-marked
              // there, so translating it here always finds a key. See http/progress.ts.
              html`<div class="stage"><span class="dot"></span>${t(this.stage || firstStage())}…</div>`
            : this.mode === "prompt"
              ? html`<div class="chips">
                ${examplePrompts().map(
                  (p) =>
                    html`<span class="chip" @click=${() => {
                      this.prompt = p;
                      void this.generate();
                    }}>${p}</span>`
                )}
              </div>`
              : html`<div class="chips"><span class="chip" @click=${() => (this.document = SAMPLE_PRD)}>${t("Load a sample PRD")}</span></div>`
        }
      </div>

      <div class="gallery">
        <h2>${t("Your workspaces")}</h2>
        ${
          this.dashboards.length === 0
            ? html`<div class="empty">${t("Nothing yet — generate your first dashboard above.")}</div>`
            : html`<div class="cards">
              ${this.dashboards.map(
                (d) => html`
                  <div class="card" @click=${() => go(`/d/${d.id}`)}>
                    <div class="title">${d.title}</div>
                    <div class="meta">
                      ${
                        d.published
                          ? html`<span class="badge published">${t("Published")}</span>
                            ${d.hasUnpublishedChanges ? html`<span class="badge changes">${t("unpublished edits")}</span>` : nothing}`
                          : html`<span class="badge draft">${t("Draft")}</span>`
                      }
                      <span>${t("v{n}", { n: d.checkpointCount })}</span>
                      <span>${t("{date, date, medium}", { date: new Date(d.updatedAt) })}</span>
                      ${
                        d.totalTokens && d.totalTokens.input + d.totalTokens.output > 0
                          ? html`<span
                              class="tokens"
                              title=${t("{input, number} in · {output, number} out", {
                                input: d.totalTokens.input,
                                output: d.totalTokens.output,
                              })}
                              >🔢 ${formatTokens(d.totalTokens.input + d.totalTokens.output)}</span
                            >`
                          : nothing
                      }
                    </div>
                    <button
                      class="del"
                      title=${t("Delete")}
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
            </div>`
        }
      </div>
    `;
  }

  private onDropFile(e: DragEvent): void {
    e.preventDefault();
    const file = e.dataTransfer?.files[0];
    if (!file) return;
    void file.text().then((t) => (this.document = t));
  }

  /** Open the multi-step wizard. Any text typed in the prompt box tailors it
   * (the wizard is then LLM-authored); empty falls back to the report preset. */
  private openWizard(): void {
    const p = this.prompt.trim();
    go(`/wizard${p ? `?p=${encodeURIComponent(p)}` : ""}`);
  }

  /** Create an interactive report-builder form dashboard and open it. */
  private async openReportForm(): Promise<void> {
    try {
      const { dashboardId } = await client.newReportForm();
      go(`/d/${dashboardId}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  private async generate(): Promise<void> {
    const isPrd = this.mode === "prd";
    const prompt = isPrd ? "Build the dashboard this PRD describes." : this.prompt.trim();
    const document = isPrd ? this.document.trim() : undefined;
    if ((isPrd ? (document?.length ?? 0) < 20 : prompt.length === 0) || this.generating) return;
    this.generating = true;
    this.stage = firstStage();
    try {
      const requestId = `req_${Date.now()}`;
      const res = await client.generate(
        prompt,
        requestId,
        document,
        this.applicationId || undefined
      );
      // Hand the first-paint hydration data to the studio (survives the route
      // hop). The conversation itself is restored from the durable chat surface.
      sessionStorage.setItem(`genui.seed.${res.dashboardId}`, JSON.stringify(res.data ?? {}));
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
