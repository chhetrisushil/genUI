import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { localizeNeutral } from "@genui/shared";
import type { AgentPanel, ChatEntry } from "./dashboard-store.js";
import "@loom-ui/renderer-lit/elements/lu-a2ui-view"; // defines <lu-a2ui-view>, the agent answer panels' renderer
import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { collectFieldValues, fieldErrorMap, formFieldStyles, renderField } from "./form-fields.js";

// The conversation panel: user prompts, agent change-summaries, system cards
// (tool discovery / drift repair), staged progress, and the refine input.
// Emits `refine` {prompt} when the user submits.

/** Response time for a chat message: 640 → "640ms", 2300 → "2.3s". */
function fmtDuration(ms: number): string {
  return ms < 1000
    ? t("{ms, number}ms", { ms: Math.round(ms) })
    : t("{s}s", { s: (ms / 1000).toFixed(1) });
}

@customElement("chat-panel")
export class ChatPanel extends LitElement {
  @property({ attribute: false }) entries: ChatEntry[] = [];
  /** A2UI answer panels the data-analyst authored (agent surface), rendered
   * below the conversation via loom-ui's generic lu-a2ui-view renderer. */
  @property({ attribute: false }) agentPanels: AgentPanel[] = [];
  @property({ type: Boolean }) busy = false;
  @property({ type: Boolean }) autofocusInput = false;
  /** Empty means "use the default", which has to be resolved at render time — a
   * default assigned here would be captured before the locale is active. */
  @property() placeholder = "";
  /** Title of a widget the user clicked to scope the next message. */
  @property() contextTitle: string | null = null;

  constructor() {
    super();
    localized(this);
  }

  /** Per-gate field errors (keyed by executionId) for inline validation. */
  private formErrors: Record<string, Record<string, string>> = {};

  static styles = [
    formFieldStyles,
    css`
    :host {
      display: flex;
      flex-direction: column;
      width: 320px;
      flex: none;
      border-inline-end: 1px solid var(--gx-border);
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
    .agent-panels {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .agent-panel {
      align-self: stretch;
      border-radius: 10px;
      padding: 9px 12px;
      font-size: 12.5px;
      line-height: 1.5;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-accent-soft);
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
    .gate-form .ff {
      gap: 3px;
      margin-bottom: 0;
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
      border-inline-start: 2px solid rgba(255, 255, 255, 0.5);
      padding-inline-start: 6px;
    }
    .msg-time {
      font-size: 10.5px;
      color: var(--gx-text-dim);
      margin-top: 4px;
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
  `,
  ];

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
        ${
          this.agentPanels.length > 0
            ? html`<div class="agent-panels">
              ${repeat(
                this.agentPanels,
                (p) => p.id,
                (p) =>
                  html`<div class="agent-panel"><lu-a2ui-view .view=${p.view} .data=${{}}></lu-a2ui-view></div>`
              )}
            </div>`
            : nothing
        }
      </div>
      ${
        this.contextTitle
          ? html`<div class="context-chip">
            <span>↳ ${t("referencing")} <b>${this.contextTitle}</b></span>
            <button title=${t("Clear")} @click=${() => this.dispatchEvent(new CustomEvent("clear-context", { bubbles: true, composed: true }))}>✕</button>
          </div>`
          : nothing
      }
      <div class="composer">
        <textarea
          placeholder=${
            this.contextTitle
              ? t('Change "{widget}"…', { widget: this.contextTitle })
              : this.placeholder || t("Refine this dashboard…")
          }
          ?disabled=${this.busy}
          @keydown=${(ev: KeyboardEvent) => {
            if (ev.key === "Enter" && !ev.shiftKey) {
              ev.preventDefault();
              this.submit();
            }
          }}
        ></textarea>
        <button class="send" ?disabled=${this.busy} title=${t("Ask the data analyst")} @click=${() => this.submitAsk()}>🔎</button>
        <button class="send" ?disabled=${this.busy} title=${t("Send")} @click=${() => this.submit()}>➤</button>
      </div>
      <div class="hint">
        ${
          this.contextTitle
            ? t('e.g. "make it bigger", "add orders", "remove it"')
            : t("⏎ refine · 🔎 ask the analyst · click a widget to reference it")
        }
      </div>
    `;
  }

  private submitAsk(): void {
    const ta = this.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement | null;
    const question = ta?.value.trim() ?? "";
    if (question.length === 0 || this.busy) return;
    if (ta) ta.value = "";
    this.dispatchEvent(
      new CustomEvent("ask", { detail: { question }, bubbles: true, composed: true })
    );
  }

  private renderEntry(e: ChatEntry) {
    // A neutral line (what a viewer reads in place of an editor's words, or a repair card) is a
    // catalogue string — in the reader's language; authored text is shown as written.
    const text = localizeNeutral(e.text, t);
    if (e.author === "user") {
      return html`<div class="msg user">
        ${e.context ? html`<div class="msg-context">↳ ${e.context}</div>` : nothing}${text}
      </div>`;
    }
    if (e.author === "agent") {
      return html`<div class="msg agent">
        ${text}
        ${
          typeof e.durationMs === "number"
            ? html`<div class="msg-time" title=${t("Time to respond")}>⏱ ${fmtDuration(e.durationMs)}</div>`
            : nothing
        }
      </div>`;
    }
    if (e.kind === "progress") {
      // Progress text is written by the server (msg()-marked there) or by the
      // studio; either way it arrives as an English catalogue key.
      return html`<div class="msg system progress"><span class="dot"></span>${t(e.text)}…</div>`;
    }
    return html`
      <div class="msg system ${e.kind ?? ""}">
        ${text}
        ${
          e.gate?.form
            ? this.renderForm(e.gate)
            : e.gate
              ? html`<div class="action">
                <button @click=${() => this.dispatchGate(e.gate!.executionId, { values: {} })}>${t("Approve")}</button>
                <button class="ghost" @click=${() => this.dispatchGate(e.gate!.executionId, { cancel: true })}>${t("Reject")}</button>
              </div>`
              : e.action
                ? html`<div class="action">
                  <button
                    @click=${() =>
                      this.dispatchEvent(
                        new CustomEvent("refine", {
                          detail: { prompt: e.action?.prompt },
                          bubbles: true,
                          composed: true,
                        })
                      )}
                  >
                    ${e.action.label}
                  </button>
                </div>`
                : nothing
        }
      </div>
    `;
  }

  private renderForm(gate: NonNullable<ChatEntry["gate"]>) {
    const form = gate.form!;
    const errors = this.formErrors[gate.executionId] ?? {};
    return html`
      <div class="gate-form">
        ${form.fields.map((f) => renderField(f, errors[f.name]))}
        <div class="action">
          <button ?disabled=${this.busy} @click=${(ev: Event) => this.submitForm(ev, gate)}>
            ${form.submitLabel ?? t("Submit")}
          </button>
          <button class="ghost" ?disabled=${this.busy} @click=${() => this.dispatchGate(gate.executionId, { cancel: true })}>
            ${t("Cancel")}
          </button>
        </div>
      </div>
    `;
  }

  private submitForm(ev: Event, gate: NonNullable<ChatEntry["gate"]>): void {
    const root = (ev.target as HTMLElement).closest(".gate-form");
    if (!root) return;
    const fields = gate.form!.fields;
    const values = collectFieldValues(root, fields);
    const errors = fieldErrorMap(fields, values);
    if (Object.keys(errors).length > 0) {
      this.formErrors = { ...this.formErrors, [gate.executionId]: errors };
      this.requestUpdate();
      return;
    }
    delete this.formErrors[gate.executionId];
    this.dispatchGate(gate.executionId, { values });
  }

  private dispatchGate(
    executionId: string,
    payload: { cancel?: boolean; values?: Record<string, unknown> }
  ): void {
    this.dispatchEvent(
      new CustomEvent("gate-respond", {
        detail: { executionId, ...payload },
        bubbles: true,
        composed: true,
      })
    );
  }

  private submit(): void {
    const ta = this.shadowRoot?.querySelector("textarea") as HTMLTextAreaElement | null;
    const prompt = ta?.value.trim() ?? "";
    if (prompt.length === 0 || this.busy) return;
    if (ta) ta.value = "";
    this.dispatchEvent(
      new CustomEvent("refine", { detail: { prompt }, bubbles: true, composed: true })
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "chat-panel": ChatPanel;
  }
}
