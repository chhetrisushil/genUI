import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { WizardStepView } from "@genui/shared";
import { go } from "../router.js";
import { client, showToast } from "../state.js";

// The report wizard: a guided, multi-step form that walks the user through
// scope → segment → detail, then generates a dashboard from the assembled
// answers. Each step submits its values to the durable workflow (which parks on
// the next gate) via the wizard endpoints; the final step generates and we
// navigate to the new dashboard. Forward-only — the durable run advances a step
// at a time and doesn't rewind.

@customElement("wizard-page")
export class WizardPage extends LitElement {
  @state() private view?: WizardStepView;
  @state() private loading = true;
  @state() private busy = false;
  @state() private generating = false;
  @state() private error = "";

  static styles = css`
    :host {
      display: block;
      flex: 1;
      overflow-y: auto;
      padding: 48px 24px;
    }
    .card {
      max-width: 560px;
      margin: 0 auto;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: 16px;
      padding: 28px;
    }
    .head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 6px;
    }
    h1 {
      font-size: 20px;
      letter-spacing: -0.02em;
    }
    .step-count {
      font-size: 12px;
      color: var(--gx-text-dim);
    }
    .progress {
      display: flex;
      gap: 6px;
      margin: 14px 0 20px;
    }
    .progress .seg {
      flex: 1;
      height: 4px;
      border-radius: 999px;
      background: var(--gx-border);
    }
    .progress .seg.done {
      background: var(--gx-accent);
    }
    .question {
      color: var(--gx-text-dim);
      font-size: 13px;
      margin-bottom: 18px;
    }
    .field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 16px;
    }
    .field > span {
      font-size: 12px;
      color: var(--gx-text-dim);
    }
    input,
    select,
    textarea {
      background: var(--gx-bg);
      border: 1px solid var(--gx-border);
      border-radius: 10px;
      color: var(--gx-text);
      font: inherit;
      padding: 10px 12px;
      outline: none;
    }
    textarea {
      min-height: 72px;
      resize: vertical;
    }
    input:focus,
    select:focus,
    textarea:focus {
      border-color: var(--gx-accent);
      box-shadow: 0 0 0 3px var(--gx-accent-soft);
    }
    .invalid {
      border-color: #f87171;
    }
    .actions {
      display: flex;
      gap: 10px;
      justify-content: flex-end;
      margin-top: 22px;
    }
    button {
      border-radius: 10px;
      padding: 10px 18px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid transparent;
    }
    button.primary {
      background: var(--gx-accent);
      color: white;
      border: none;
    }
    button.ghost {
      background: none;
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      font-weight: 500;
    }
    button:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .state {
      text-align: center;
      color: var(--gx-text-dim);
      font-size: 13px;
      padding: 20px;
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
    .err {
      color: #f87171;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    void this.begin();
  }

  private async begin(): Promise<void> {
    this.loading = true;
    this.error = "";
    try {
      const res = await client.startWizard();
      this.loading = false;
      if (res.status === "step") this.view = res.view;
      else go("/"); // a zero-step wizard would complete immediately — nothing to show
    } catch (err) {
      this.loading = false;
      this.error = err instanceof Error ? err.message : String(err);
    }
  }

  render() {
    if (this.generating) {
      return html`<div class="card">
        <div class="state"><span class="dot"></span>Generating your report…</div>
      </div>`;
    }
    if (this.loading) {
      return html`<div class="card"><div class="state"><span class="dot"></span>Preparing the wizard…</div></div>`;
    }
    if (this.error) {
      return html`<div class="card">
        <div class="state err">${this.error}</div>
        <div class="actions"><button class="ghost" @click=${() => go("/")}>Back home</button></div>
      </div>`;
    }
    const v = this.view;
    if (!v) return nothing;
    return html`
      <div class="card">
        <div class="head">
          <h1>${v.title ?? "Report wizard"}</h1>
          <span class="step-count">Step ${v.step} of ${v.totalSteps}</span>
        </div>
        <div class="progress">
          ${Array.from({ length: v.totalSteps }, (_, i) => html`<span class="seg ${i < v.step ? "done" : ""}"></span>`)}
        </div>
        ${v.question ? html`<div class="question">${v.question}</div>` : nothing}
        <div class="form">
          ${v.form.fields.map(
            (f) => html`
              <label class="field">
                <span>${f.label}${f.required ? " *" : ""}</span>
                ${f.kind === "select"
                  ? html`<select name=${f.name}>
                      ${(f.options ?? []).map((o) => html`<option value=${o} ?selected=${o === f.default}>${o}</option>`)}
                    </select>`
                  : f.kind === "textarea"
                    ? html`<textarea name=${f.name} placeholder=${f.placeholder ?? ""} .value=${f.default ?? ""}></textarea>`
                    : html`<input
                        name=${f.name}
                        type=${f.kind === "number" ? "number" : "text"}
                        placeholder=${f.placeholder ?? ""}
                        .value=${f.default ?? ""}
                      />`}
              </label>
            `
          )}
        </div>
        <div class="actions">
          <button class="ghost" ?disabled=${this.busy} @click=${() => this.cancel()}>Cancel</button>
          <button class="primary" ?disabled=${this.busy} @click=${() => this.submit()}>
            ${v.form.submitLabel ?? "Next"}
          </button>
        </div>
      </div>
    `;
  }

  private submit(): void {
    const v = this.view;
    if (!v || this.busy) return;
    const root = this.shadowRoot?.querySelector(".form");
    if (!root) return;
    const values: Record<string, string> = {};
    let missing = false;
    for (const f of v.form.fields) {
      const el = root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[name="${f.name}"]`);
      const value = (el?.value ?? "").trim();
      el?.classList.toggle("invalid", Boolean(f.required) && value.length === 0);
      if (f.required && value.length === 0) missing = true;
      values[f.name] = value;
    }
    if (missing) return;
    const isLast = v.step >= v.totalSteps;
    void this.advance(v.executionId, { values }, isLast);
  }

  private cancel(): void {
    const v = this.view;
    if (!v) return void go("/");
    // Best-effort: tell the server to abandon the parked run, then leave.
    void client.respondWizard(v.executionId, { cancel: true }).catch(() => {});
    go("/");
  }

  private async advance(
    executionId: string,
    payload: { values: Record<string, unknown> },
    isLast: boolean
  ): Promise<void> {
    this.busy = true;
    if (isLast) this.generating = true;
    try {
      const res = await client.respondWizard(executionId, payload);
      if (res.status === "step") {
        this.view = res.view;
      } else if (res.status === "done") {
        go(`/d/${res.dashboardId}`);
      } else {
        go("/");
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
      this.generating = false;
    } finally {
      this.busy = false;
    }
  }
}
