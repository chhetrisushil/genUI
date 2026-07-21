import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { ChatEntry } from "@genui/ui-sdk";

// The conversation panel: user prompts, agent change-summaries, system cards
// (tool discovery / drift repair), staged progress, and the refine input.
// Emits `refine` {prompt} when the user submits.

@customElement("chat-panel")
export class ChatPanel extends LitElement {
  @property({ attribute: false }) entries: ChatEntry[] = [];
  @property({ type: Boolean }) busy = false;
  @property({ type: Boolean }) autofocusInput = false;
  @property() placeholder = "Refine this dashboard…";
  /** Title of a widget the user clicked to scope the next message. */
  @property() contextTitle: string | null = null;

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      width: 320px;
      flex: none;
      border-right: 1px solid var(--gx-border);
      background: var(--gx-panel);
      min-height: 0;
    }
    .feed {
      flex: 1;
      overflow-y: auto;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .msg {
      border-radius: 10px;
      padding: 9px 12px;
      font-size: 12.5px;
      line-height: 1.5;
      max-width: 95%;
    }
    .user {
      align-self: flex-end;
      background: var(--gx-accent);
      color: white;
    }
    .agent {
      align-self: flex-start;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
    }
    .system {
      align-self: stretch;
      background: transparent;
      border: 1px dashed var(--gx-border);
      color: var(--gx-text-dim);
      font-size: 12px;
    }
    .system.tool_discovered {
      border-color: rgba(99, 102, 241, 0.5);
      color: var(--gx-text);
    }
    .system.drift_repaired,
    .system.tool_changed {
      border-color: rgba(251, 191, 36, 0.5);
      color: var(--gx-text);
    }
    .system.tool_removed {
      border-color: rgba(248, 113, 113, 0.5);
      color: var(--gx-text);
    }
    .system.error {
      border-color: rgba(248, 113, 113, 0.6);
      color: #f87171;
    }
    .system.progress {
      border: none;
      color: var(--gx-accent);
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 12px;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--gx-accent);
      animation: pulse 1s ease-in-out infinite;
      flex: none;
    }
    @keyframes pulse {
      50% {
        opacity: 0.25;
      }
    }
    .action {
      margin-top: 7px;
      display: flex;
      gap: 6px;
    }
    .action button {
      background: var(--gx-accent-soft);
      color: var(--gx-accent);
      border: none;
      border-radius: 7px;
      padding: 5px 10px;
      font: inherit;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .action button.ghost {
      background: none;
      color: var(--gx-text-dim);
    }
    .action button[disabled] {
      opacity: 0.5;
      cursor: default;
    }
    /* Interactive form (clarification gate input). */
    .gate-form {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .gate-form .field {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .gate-form .field > span {
      font-size: 11px;
      color: var(--gx-text-dim);
    }
    .gate-form input,
    .gate-form select,
    .gate-form textarea {
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 6px;
      padding: 5px 8px;
      font: inherit;
      font-size: 12px;
      box-sizing: border-box;
    }
    .gate-form textarea {
      min-height: 48px;
      resize: vertical;
    }
    .gate-form .invalid {
      border-color: var(--gx-critical, #f87171);
    }
    .context-chip {
      flex: none;
      margin: 0 12px;
      padding: 6px 10px;
      background: var(--gx-accent-soft);
      border: 1px solid var(--gx-accent);
      border-radius: 8px 8px 0 0;
      border-bottom: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11.5px;
      color: var(--gx-text);
    }
    .context-chip b {
      color: var(--gx-accent);
    }
    .context-chip button {
      background: none;
      border: none;
      color: var(--gx-text-dim);
      cursor: pointer;
      font-size: 12px;
    }
    .msg-context {
      font-size: 10.5px;
      opacity: 0.85;
      margin-bottom: 3px;
      border-left: 2px solid rgba(255, 255, 255, 0.5);
      padding-left: 6px;
    }
    .composer {
      flex: none;
      padding: 12px;
      border-top: 1px solid var(--gx-border);
      display: flex;
      gap: 8px;
    }
    textarea {
      flex: 1;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 10px;
      color: var(--gx-text);
      font: inherit;
      font-size: 12.5px;
      padding: 9px 10px;
      resize: none;
      min-height: 38px;
      max-height: 120px;
      outline: none;
    }
    textarea:focus {
      border-color: var(--gx-accent);
    }
    .send {
      align-self: flex-end;
      background: var(--gx-accent);
      border: none;
      color: white;
      border-radius: 9px;
      width: 34px;
      height: 34px;
      cursor: pointer;
      font-size: 14px;
    }
    .send:disabled {
      opacity: 0.5;
      cursor: default;
    }
    .hint {
      padding: 0 14px 10px;
      font-size: 10.5px;
      color: var(--gx-text-dim);
    }
  `;

  protected updated(): void {
    const feed = this.shadowRoot?.querySelector(".feed");
    if (feed) feed.scrollTop = feed.scrollHeight;
    if (this.autofocusInput) {
      (this.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement | null)?.focus();
      this.autofocusInput = false;
    }
  }

  render() {
    return html`
      <div class="feed">
        ${this.entries.map((e) => this.renderEntry(e))}
      </div>
      ${this.contextTitle
        ? html`<div class="context-chip">
            <span>↳ referencing <b>${this.contextTitle}</b></span>
            <button title="Clear" @click=${() => this.dispatchEvent(new CustomEvent("clear-context", { bubbles: true, composed: true }))}>✕</button>
          </div>`
        : nothing}
      <div class="composer">
        <textarea
          placeholder=${this.contextTitle ? `Change "${this.contextTitle}"…` : this.placeholder}
          ?disabled=${this.busy}
          @keydown=${(ev: KeyboardEvent) => {
            if (ev.key === "Enter" && !ev.shiftKey) {
              ev.preventDefault();
              this.submit();
            }
          }}
        ></textarea>
        <button class="send" ?disabled=${this.busy} title="Ask the data analyst" @click=${() => this.submitAsk()}>🔎</button>
        <button class="send" ?disabled=${this.busy} title="Send" @click=${() => this.submit()}>➤</button>
      </div>
      <div class="hint">${this.contextTitle ? 'e.g. "make it bigger", "add orders", "remove it"' : "⏎ refine · 🔎 ask the analyst · click a widget to reference it"}</div>
    `;
  }

  private submitAsk(): void {
    const ta = this.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement | null;
    const question = ta?.value.trim() ?? "";
    if (question.length === 0 || this.busy) return;
    if (ta) ta.value = "";
    this.dispatchEvent(new CustomEvent("ask", { detail: { question }, bubbles: true, composed: true }));
  }

  private renderEntry(e: ChatEntry) {
    if (e.author === "user") {
      return html`<div class="msg user">
        ${e.context ? html`<div class="msg-context">↳ ${e.context}</div>` : nothing}${e.text}
      </div>`;
    }
    if (e.author === "agent") return html`<div class="msg agent">${e.text}</div>`;
    if (e.kind === "progress") {
      return html`<div class="msg system progress"><span class="dot"></span>${e.text}…</div>`;
    }
    return html`
      <div class="msg system ${e.kind ?? ""}">
        ${e.text}
        ${e.gate?.form
          ? this.renderForm(e.gate)
          : e.gate
            ? html`<div class="action">
                <button @click=${() => this.dispatchGate(e.gate!.executionId, { values: {} })}>Approve</button>
                <button class="ghost" @click=${() => this.dispatchGate(e.gate!.executionId, { cancel: true })}>Reject</button>
              </div>`
            : e.action
              ? html`<div class="action">
                  <button
                    @click=${() =>
                      this.dispatchEvent(
                        new CustomEvent("refine", { detail: { prompt: e.action?.prompt }, bubbles: true, composed: true })
                      )}
                  >
                    ${e.action.label}
                  </button>
                </div>`
              : nothing}
      </div>
    `;
  }

  private renderForm(gate: NonNullable<ChatEntry["gate"]>) {
    const form = gate.form!;
    return html`
      <div class="gate-form">
        ${form.fields.map(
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
        <div class="action">
          <button ?disabled=${this.busy} @click=${(ev: Event) => this.submitForm(ev, gate)}>
            ${form.submitLabel ?? "Submit"}
          </button>
          <button class="ghost" ?disabled=${this.busy} @click=${() => this.dispatchGate(gate.executionId, { cancel: true })}>
            Cancel
          </button>
        </div>
      </div>
    `;
  }

  private submitForm(ev: Event, gate: NonNullable<ChatEntry["gate"]>): void {
    const root = (ev.target as HTMLElement).closest(".gate-form");
    if (!root) return;
    const values: Record<string, string> = {};
    let missing = false;
    for (const f of gate.form!.fields) {
      const el = root.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(`[name="${f.name}"]`);
      const v = (el?.value ?? "").trim();
      el?.classList.toggle("invalid", Boolean(f.required) && v.length === 0);
      if (f.required && v.length === 0) missing = true;
      values[f.name] = v;
    }
    if (missing) return;
    this.dispatchGate(gate.executionId, { values });
  }

  private dispatchGate(executionId: string, payload: { cancel?: boolean; values?: Record<string, unknown> }): void {
    this.dispatchEvent(
      new CustomEvent("gate-respond", { detail: { executionId, ...payload }, bubbles: true, composed: true })
    );
  }

  private submit(): void {
    const ta = this.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement | null;
    const prompt = ta?.value.trim() ?? "";
    if (prompt.length === 0 || this.busy) return;
    if (ta) ta.value = "";
    this.dispatchEvent(new CustomEvent("refine", { detail: { prompt }, bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "chat-panel": ChatPanel;
  }
}
