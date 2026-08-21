import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { CodegenResult, CodegenTarget } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { client, showToast } from "../state.js";

// Legacy code generation (Flow 2 §3.3): compile the blueprint to standalone
// frontend code, preview the files, download, or submit as a changelist to a
// team. Emits `close`.

@customElement("codegen-dialog")
export class CodegenDialog extends LitElement {
  @property() dashboardId = "";
  @state() private target: CodegenTarget = "html";
  @state() private result: CodegenResult | null = null;
  @state() private activeFile = 0;
  @state() private working = false;

  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    .backdrop { position: fixed; inset: 0; background: rgba(0,0,0,.55); display: flex; align-items: center; justify-content: center; z-index: 60; }
    .dialog { background: var(--gx-panel); border: 1px solid var(--gx-border); border-radius: 14px; width: min(880px, 92vw); height: min(680px, 90vh); display: flex; flex-direction: column; box-shadow: 0 20px 60px rgba(0,0,0,.6); }
    header { padding: 16px 20px; border-bottom: 1px solid var(--gx-border); display: flex; align-items: center; gap: 12px; }
    h2 { font-size: 16px; margin: 0; }
    .spacer { flex: 1; }
    .seg { display: flex; border: 1px solid var(--gx-border); border-radius: 8px; overflow: hidden; }
    .seg button { background: var(--gx-panel-2); border: none; color: var(--gx-text-dim); font: inherit; font-size: 12px; padding: 6px 12px; cursor: pointer; }
    .seg button.on { background: var(--gx-accent); color: #fff; }
    button.btn { background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 6px 12px; font: inherit; font-size: 12px; cursor: pointer; }
    button.primary { background: var(--gx-accent); border-color: var(--gx-accent); color: #fff; font-weight: 600; }
    .body { flex: 1; display: flex; min-height: 0; }
    .files { width: 220px; border-inline-end: 1px solid var(--gx-border); overflow-y: auto; padding: 8px; flex: none; }
    .file { padding: 6px 8px; border-radius: 6px; font-size: 12px; cursor: pointer; color: var(--gx-text-dim); font-family: ui-monospace, Menlo, monospace; word-break: break-all; }
    .file.on { background: var(--gx-accent-soft); color: var(--gx-text); }
    pre { flex: 1; margin: 0; overflow: auto; padding: 14px; font-family: ui-monospace, Menlo, monospace; font-size: 12px; line-height: 1.5; color: var(--gx-text); }
    .empty { flex: 1; display: flex; align-items: center; justify-content: center; color: var(--gx-text-dim); flex-direction: column; gap: 12px; }
    .summary { font-size: 12px; color: var(--gx-text-dim); padding: 10px 20px; border-top: 1px solid var(--gx-border); display: flex; gap: 10px; align-items: center; }
    footer { padding: 12px 20px; border-top: 1px solid var(--gx-border); display: flex; gap: 8px; justify-content: flex-end; }
  `;

  render() {
    const f = this.result?.files[this.activeFile];
    return html`
      <div class="backdrop" @click=${(e: Event) => {
        if (e.target === e.currentTarget) this.close();
      }}>
        <div class="dialog">
          <header>
            <h2>${t("Generate frontend code")}</h2>
            <div class="seg">
              <button class=${this.target === "html" ? "on" : ""} @click=${() => this.setTarget("html")}>${t("Standalone HTML")}</button>
              <button class=${this.target === "react" ? "on" : ""} @click=${() => this.setTarget("react")}>${t("React + TS")}</button>
            </div>
            <span class="spacer"></span>
            <button class="btn primary" ?disabled=${this.working} @click=${() => this.generate()}>${this.working ? t("Compiling…") : t("Compile")}</button>
          </header>
          <div class="body">
            ${
              this.result
                ? html`
                  <div class="files">
                    ${this.result.files.map(
                      (file, i) =>
                        html`<div class="file ${i === this.activeFile ? "on" : ""}" @click=${() => (this.activeFile = i)}>${file.path}</div>`
                    )}
                  </div>
                  <pre>${f?.contents}</pre>
                `
                : html`<div class="empty">
                  ${t("Compile the blueprint into code that runs without the GenUI runtime.")}<br />
                  ${t("For legacy apps that can't host the dynamic runtime.")}
                </div>`
            }
          </div>
          ${this.result ? html`<div class="summary">📦 ${this.result.summary}</div>` : nothing}
          <footer>
            ${
              this.result
                ? html`
                  <button class="btn" @click=${() => this.download()}>${t("Download {file}", { file: f?.path.split("/").pop() ?? "" })}</button>
                  <button class="btn primary" @click=${() => this.submitCl()}>${t("Submit as changelist →")}</button>
                `
                : nothing
            }
            <button class="btn" @click=${() => this.close()}>${t("Close")}</button>
          </footer>
        </div>
      </div>
    `;
  }

  private setTarget(t: CodegenTarget): void {
    this.target = t;
    this.result = null;
    this.activeFile = 0;
  }

  private async generate(): Promise<void> {
    this.working = true;
    try {
      this.result = await client.codegen(this.dashboardId, this.target);
      this.activeFile = 0;
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      this.working = false;
    }
  }

  private download(): void {
    const f = this.result?.files[this.activeFile];
    if (!f) return;
    const blob = new Blob([f.contents], { type: "text/plain" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = f.path.split("/").pop() ?? "file.txt";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  private async submitCl(): Promise<void> {
    try {
      const cl = await client.createChangelist(this.dashboardId, this.target, "web-platform");
      showToast(t("Changelist {id} routed to {team}", { id: cl.id, team: cl.team }));
      this.close();
      location.hash = "/changelists";
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  }

  private close(): void {
    this.dispatchEvent(new CustomEvent("close", { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "codegen-dialog": CodegenDialog;
  }
}
