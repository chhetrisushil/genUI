import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { OperationRecord } from "../api.js";
import { tokens } from "./tokens.js";

// Conversational refinement: type an instruction ("add a bar chart of revenue by
// region", "remove the orders table") and the agent lands the change as ONE
// `prompt` operation. The transcript is the lineage's prompt-op history — each
// turn is a real version, so scrub/rebase apply to the conversation too.
@customElement("refine-panel")
export class RefinePanel extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .thread { display: flex; flex-direction: column; gap: 6px; margin-bottom: 10px; max-height: 180px; overflow: auto; }
      .turn { display: flex; gap: 8px; align-items: baseline; }
      .seq { font-family: ui-monospace, Menlo, monospace; color: var(--gx-text-dim); font-size: 11px; width: 20px; text-align: right; flex: none; }
      .msg { background: var(--gx-panel-2); border: 1px solid var(--gx-border); border-radius: 8px; padding: 6px 10px; font-size: 12px; }
      .empty { color: var(--gx-text-dim); font-size: 12px; margin-bottom: 8px; }
      form { display: flex; gap: 6px; }
      input { flex: 1; }
      .hint { font-size: 11px; color: var(--gx-text-dim); margin-top: 6px; }
    `,
  ];

  @property({ attribute: false }) operations: OperationRecord[] = [];
  @property({ type: Boolean }) busy = false;
  @state() private text = "";
  constructor() {
    super();
    localized(this);
  }

  private get prompts(): OperationRecord[] {
    return this.operations.filter((o) => o.op.type === "prompt");
  }

  private submit(e: Event) {
    e.preventDefault();
    const instruction = this.text.trim();
    if (!instruction || this.busy) return;
    this.dispatchEvent(
      new CustomEvent("refine", { detail: instruction, bubbles: true, composed: true })
    );
    this.text = "";
  }

  render() {
    const prompts = this.prompts;
    return html`
      ${
        prompts.length === 0
          ? html`<div class="empty">No refinements yet. Describe a change in plain language.</div>`
          : html`<div class="thread">
            ${prompts.map((r) => html`<div class="turn"><span class="seq">${r.seq}</span><span class="msg">${r.op.type === "prompt" ? r.op.text : ""}</span></div>`)}
          </div>`
      }
      <form @submit=${(e: Event) => this.submit(e)}>
        <input placeholder=${this.busy ? t("refining…") : t('e.g. "add a bar chart of revenue by region"')} ?disabled=${this.busy} .value=${this.text} @input=${(e: Event) => (this.text = (e.target as HTMLInputElement).value)} />
        <button class="primary" type="submit" ?disabled=${this.busy || this.text.trim() === ""}>${this.busy ? "…" : "Send"}</button>
      </form>
      <div class="hint">
        ${t("Each instruction lands as one")} <span class="mono">${t("prompt")}</span>
        ${t("operation — a new version you can scrub, fork, or rebase.")}
      </div>
    `;
  }
}
