import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { ChangelistInfo } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, showToast } from "../state.js";

// The changelist queue (Flow 2 §3.3): generated-code CLs routed to owning teams
// for standard CI/CD. Simulated review/merge, mirroring the legacy handoff.

/** Status is a wire value, so it is mapped to copy rather than rendered raw. */
const statusLabel = (status: string): string =>
  t("{status, select, open {Open} merged {Merged} other {{status}}}", { status });

@customElement("changelists-page")
export class ChangelistsPage extends LitElement {
  @state() private changelists: ChangelistInfo[] = [];
  @state() private active: ChangelistInfo | null = null;
  @state() private activeFile = 0;

  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    :host { display: flex; flex: 1; min-height: 0; }
    .list { width: 340px; border-inline-end: 1px solid var(--gx-border); overflow-y: auto; padding: 16px; flex: none; }
    .list h1 { font-size: 18px; margin: 0 0 4px; }
    .sub { color: var(--gx-text-dim); font-size: 12px; margin-bottom: 16px; }
    .cl { border: 1px solid var(--gx-border); border-radius: 10px; padding: 12px; margin-bottom: 10px; cursor: pointer; }
    .cl:hover, .cl.on { border-color: var(--gx-accent); }
    .cl .t { font-weight: 600; font-size: 13px; margin-bottom: 5px; }
    .row { display: flex; gap: 8px; align-items: center; font-size: 11px; color: var(--gx-text-dim); }
    .badge { border-radius: 999px; padding: 1px 8px; font-size: 10px; font-weight: 600; }
    .open { background: rgba(251,191,36,.14); color: #fbbf24; }
    .merged { background: rgba(74,222,128,.14); color: #4ade80; }
    .detail { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .dhead { padding: 16px 20px; border-bottom: 1px solid var(--gx-border); display: flex; align-items: center; gap: 12px; }
    .dhead h2 { font-size: 15px; margin: 0; }
    .spacer { flex: 1; }
    button.act { background: var(--gx-accent); color: #fff; border: none; border-radius: 8px; padding: 7px 14px; font: inherit; font-weight: 600; cursor: pointer; }
    button.ghost { background: var(--gx-panel-2); color: var(--gx-text); border: 1px solid var(--gx-border); border-radius: 8px; padding: 7px 12px; font: inherit; cursor: pointer; }
    .files { display: flex; gap: 6px; padding: 8px 20px; border-bottom: 1px solid var(--gx-border); overflow-x: auto; }
    .files button { background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text-dim); border-radius: 6px; padding: 5px 9px; font: inherit; font-size: 11px; cursor: pointer; white-space: nowrap; font-family: ui-monospace, Menlo, monospace; }
    .files button.on { background: var(--gx-accent-soft); color: var(--gx-text); border-color: var(--gx-accent); }
    pre { flex: 1; margin: 0; overflow: auto; padding: 16px 20px; font-family: ui-monospace, Menlo, monospace; font-size: 12px; line-height: 1.55; }
    .empty { flex: 1; display: flex; align-items: center; justify-content: center; color: var(--gx-text-dim); }
    .back { color: var(--gx-accent); cursor: pointer; font-size: 12px; margin-bottom: 12px; display: inline-block; }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this.refresh();
  }

  private async refresh(): Promise<void> {
    try {
      const { changelists } = await client.listChangelists();
      this.changelists = changelists;
      if (this.active)
        this.active = changelists.find((c) => c.id === this.active?.id) ?? changelists[0] ?? null;
      else this.active = changelists[0] ?? null;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  render() {
    return html`
      <div class="list">
        <span class="back" @click=${() => go("/")}>${t("← workspaces")}</span>
        <h1>${t("Changelists")}</h1>
        <div class="sub">${t("Generated-code CLs routed to owning teams for CI/CD.")}</div>
        ${
          this.changelists.length === 0
            ? html`<div class="sub">
              ${t("No changelists yet. Generate code from a dashboard's Author menu and submit it.")}
            </div>`
            : this.changelists.map(
                (
                  cl
                ) => html`<div class="cl ${this.active?.id === cl.id ? "on" : ""}" @click=${() => {
                  this.active = cl;
                  this.activeFile = 0;
                }}>
                <div class="t">${cl.title}</div>
                <div class="row">
                  <span class="badge ${cl.status}">${statusLabel(cl.status)}</span>
                  <span>→ ${cl.team}</span>
                  <span>${t("{count, plural, one {# file} other {# files}}", { count: cl.files.length })}</span>
                </div>
              </div>`
              )
        }
      </div>
      ${this.active ? this.renderDetail(this.active) : html`<div class="empty">${t("Select a changelist")}</div>`}
    `;
  }

  private renderDetail(cl: ChangelistInfo) {
    const f = cl.files[this.activeFile];
    return html`
      <div class="detail">
        <div class="dhead">
          <h2>${cl.title}</h2>
          <span class="badge ${cl.status}">${statusLabel(cl.status)}</span>
          <span class="spacer"></span>
          ${
            cl.status === "open"
              ? html`<button class="act" @click=${() => this.merge(cl.id)}>${t("Approve & merge")}</button>`
              : html`<span style="color:#4ade80;font-size:12px">${t("✓ merged to {team}", { team: cl.team })}</span>`
          }
        </div>
        <div class="files">
          ${cl.files.map((file, i) => html`<button class=${i === this.activeFile ? "on" : ""} @click=${() => (this.activeFile = i)}>${file.path}</button>`)}
        </div>
        <pre>${f?.contents}</pre>
      </div>
    `;
  }

  private async merge(id: string): Promise<void> {
    await client.mergeChangelist(id);
    showToast(t("Changelist merged"));
    await this.refresh();
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "changelists-page": ChangelistsPage;
  }
}
