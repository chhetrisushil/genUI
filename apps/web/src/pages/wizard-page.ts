import { messageOf } from "@genui/i18n";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { WizardStepView } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, showToast } from "../state.js";
import {
  collectFieldValues,
  fieldErrorMap,
  formFieldStyles,
  renderField,
} from "../studio/form-fields.js";

// The report wizard: a guided, multi-step form that walks the user through
// scope → segment → detail, then generates a dashboard from the assembled
// answers. Each step submits its values to the durable workflow (which parks on
// the next gate) via the wizard endpoints; the final step generates and we
// navigate to the new dashboard. Forward-only — the durable run advances a step
// at a time and doesn't rewind.

@customElement("wizard-page")
export class WizardPage extends LitElement {
  /** Optional user request that tailors an LLM-authored wizard (empty → preset). */
  @property() prompt = "";
  @state() private view?: WizardStepView;
  @state() private loading = true;
  @state() private busy = false;
  @state() private generating = false;
  @state() private error = "";
  @state() private fieldErrors: Record<string, string> = {};

  constructor() {
    super();
    localized(this);
  }

  static styles = [
    formFieldStyles,
    css`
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
  `,
  ];

  connectedCallback(): void {
    super.connectedCallback();
    void this.begin();
  }

  private async begin(): Promise<void> {
    this.loading = true;
    this.error = "";
    try {
      const res = await client.startWizard(this.prompt.trim() || undefined);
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
        <div class="state"><span class="dot"></span>${t("Generating your report…")}</div>
      </div>`;
    }
    if (this.loading) {
      const msg = this.prompt.trim() ? t("Designing your wizard…") : t("Preparing the wizard…");
      return html`<div class="card"><div class="state"><span class="dot"></span>${msg}</div></div>`;
    }
    if (this.error) {
      return html`<div class="card">
        <div class="state err">${this.error}</div>
        <div class="actions"><button class="ghost" @click=${() => go("/")}>${t("Back home")}</button></div>
      </div>`;
    }
    const v = this.view;
    if (!v) return nothing;
    return html`
      <div class="card">
        <div class="head">
          <h1>${messageOf(v.title ?? t("Report wizard"))}</h1>
          <span class="step-count">${t("Step {step} of {total}", { step: v.step, total: v.totalSteps })}</span>
        </div>
        <div class="progress">
          ${Array.from({ length: v.totalSteps }, (_, i) => html`<span class="seg ${i < v.step ? "done" : ""}"></span>`)}
        </div>
        ${v.question ? html`<div class="question">${v.question}</div>` : nothing}
        <div class="form">
          ${v.form.fields.map((f) => renderField(f, this.fieldErrors[f.name]))}
        </div>
        <div class="actions">
          <button class="ghost" ?disabled=${this.busy} @click=${() => this.cancel()}>${t("Cancel")}</button>
          <button class="primary" ?disabled=${this.busy} @click=${() => this.submit()}>
            ${v.form.submitLabel ?? t("Next")}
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
    const values = collectFieldValues(root, v.form.fields);
    // Inline validation first (the server re-validates authoritatively).
    const errors = fieldErrorMap(v.form.fields, values);
    if (Object.keys(errors).length > 0) {
      this.fieldErrors = errors;
      return;
    }
    this.fieldErrors = {};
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
        this.fieldErrors = {};
        this.view = res.view;
      } else if (res.status === "invalid") {
        // Server rejected the input — re-present the same step with its errors.
        this.generating = false;
        this.fieldErrors = Object.fromEntries(res.errors.map((e) => [e.field, e.message]));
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
