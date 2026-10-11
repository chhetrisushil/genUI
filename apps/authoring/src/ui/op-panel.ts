import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { type Experience, type Operation, client } from "../api.js";
import {
  WIDGET_TYPES,
  bindProviderOp,
  editableTitle,
  findNode,
  insertContainerOp,
  insertWidgetOp,
  isClientOp,
  isContainer,
  moveNodeOp,
  moveTargets,
  nodeTitle,
  providerHandles,
  removeNodeOp,
  setSpanOp,
  setTitleOp,
  unbindProviderOp,
} from "../model.js";
import { tokens } from "./tokens.js";

// The operation palette. Every button emits a loom-ui Operation (never a state diff) scoped to the
// selected node: the closed vocabulary the server validates and the replay engine consumes. A
// title edit is `setLabel` on a widget and `setTitle` on a container. This panel never builds a
// `prompt` (refine mints it server-side and the route refuses one from a client), and `emit` is
// the single door: it drops anything outside the client allowlist (reporting `op-refused`), so a
// future control cannot quietly send one.
@customElement("op-panel")
export class OpPanel extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .grp { border-top: 1px solid var(--gx-border); padding: 10px 0; }
      .grp:first-child { border-top: none; }
      .row { display: flex; gap: 6px; align-items: center; margin: 6px 0; flex-wrap: wrap; }
      label { font-size: 11px; color: var(--gx-text-dim); }
      input { width: 130px; }
      .full { flex: 1; min-width: 120px; }
      .num { width: 56px; }
    `,
  ];

  @property({ attribute: false }) head?: Experience;
  @property() selectedId = "";
  @state() private widgetTitle = "";
  /** Live tools bindable to the selected widget (built-in = instant, else reshape). */
  @state() private tools: { name: string; description: string; builtin: boolean }[] = [];
  constructor() {
    super();
    localized(this);
  }

  private toolsFor = "";

  // willUpdate, not updated(): the tool list is state derived from the selection, and setting
  // state after an update completed schedules a second update (Lit's change-in-update warning).
  willUpdate() {
    const sel = this.selected;
    if (sel?.kind === "semantic" && sel.type !== this.toolsFor) {
      this.toolsFor = sel.type;
      this.tools = [];
      const forType = sel.type;
      void client
        .compatibleTools(forType)
        .then((r) => {
          if (this.toolsFor === forType) this.tools = r.tools;
        })
        .catch(() => {});
    }
  }

  private get selected() {
    return this.head === undefined ? undefined : findNode(this.head.root, this.selectedId);
  }

  private emit(op: Operation) {
    // The single door. An operation outside the client allowlist (a `prompt`, a declassify, ...) is
    // never sent: it is reported as `op-refused` for the host and dropped.
    if (!isClientOp(op)) {
      this.dispatchEvent(
        new CustomEvent("op-refused", { detail: op, bubbles: true, composed: true })
      );
      return;
    }
    this.dispatchEvent(new CustomEvent("apply-op", { detail: op, bubbles: true, composed: true }));
  }

  private addWidget(type: string) {
    const parent = this.selected;
    if (!parent || !isContainer(parent)) return;
    this.emit(insertWidgetOp(parent, type, this.widgetTitle));
    this.widgetTitle = "";
  }

  private addContainer(direction: "row" | "column" | "grid") {
    const parent = this.selected;
    if (!parent || !isContainer(parent)) return;
    this.emit(insertContainerOp(parent, direction));
  }

  render() {
    const head = this.head;
    if (!head) return html`<p class="muted">${t("Load a blueprint to edit.")}</p>`;
    const sel = this.selected;
    if (!sel) return html`<p class="muted">${t("Select a node in the tree to act on it.")}</p>`;
    const container = isContainer(sel);
    const isRoot = sel.id === head.root.id;
    const handles = providerHandles(head);
    return html`
      <div class="grp">
        <label>${t("Selected:")} <span class="mono">${sel.id}</span> (${sel.kind === "semantic" ? sel.type : sel.kind})</label>
      </div>

      ${
        container
          ? html`
            <div class="grp">
              <h3>${t("Insert under this container")}</h3>
              <div class="row">
                <input class="full" placeholder=${t("widget title (optional)")} .value=${this.widgetTitle} @input=${(e: Event) => (this.widgetTitle = (e.target as HTMLInputElement).value)} />
              </div>
              <div class="row">
                ${WIDGET_TYPES.map((c) => html`<button @click=${() => this.addWidget(c)}>+ ${c}</button>`)}
              </div>
              <div class="row">
                <label>${t("container:")}</label>
                <button @click=${() => this.addContainer("row")}>${t("+ row")}</button>
                <button @click=${() => this.addContainer("column")}>${t("+ column")}</button>
                <button @click=${() => this.addContainer("grid")}>${t("+ grid")}</button>
              </div>
            </div>
          `
          : ""
      }

      ${
        !isRoot || container
          ? html`
            <div class="grp">
              <h3>${t("Title & placement")}</h3>
              <div class="row">
                <input class="full" aria-label=${t("title")} placeholder=${t("set title")} .value=${editableTitle(sel)} @change=${(e: Event) => this.emit(setTitleOp(sel, (e.target as HTMLInputElement).value))} />
              </div>
              ${
                !isRoot
                  ? html`<div class="row">
                    <label>${t("span (1–12)")}</label>
                    <input class="num" type="number" min="1" max="12" .value=${String(sel.span)} @change=${(e: Event) => this.emit(setSpanOp(sel.id, Number((e.target as HTMLInputElement).value)))} />
                  </div>`
                  : ""
              }
            </div>
          `
          : ""
      }

      ${
        sel.kind === "semantic"
          ? html`
            <div class="grp">
              <h3>${t("Live data")}</h3>
              <div class="row">
                <label>${t("live data:")}</label>
                <select aria-label=${t("bind to a live tool…")} ?disabled=${this.tools.length === 0} @change=${(
                  e: Event
                ) => {
                  const toolName = (e.target as HTMLSelectElement).value;
                  if (toolName)
                    this.dispatchEvent(
                      new CustomEvent("bind-tool", {
                        detail: { nodeId: sel.id, toolName },
                        bubbles: true,
                        composed: true,
                      })
                    );
                  (e.target as HTMLSelectElement).selectedIndex = 0;
                }}>
                  <option value="">${this.tools.length === 0 ? t("no tools available") : t("bind to a live tool…")}</option>
                  ${this.tools.map((tool) => html`<option value=${tool.name} title=${tool.description}>${tool.name}${tool.builtin ? "" : t(" · reshape")}</option>`)}
                </select>
              </div>
              ${
                handles.length > 0
                  ? html`<div class="row">
                    <label>${t("or an existing provider:")}</label>
                    <select aria-label=${t("bind to a provider…")} @change=${(e: Event) => {
                      const handle = (e.target as HTMLSelectElement).value;
                      if (handle) this.emit(bindProviderOp(sel.id, handle));
                      (e.target as HTMLSelectElement).selectedIndex = 0;
                    }}>
                      <option value="">${t("bind to a provider…")}</option>
                      ${handles.map((h) => html`<option value=${h}>${h}</option>`)}
                    </select>
                  </div>`
                  : ""
              }
              ${
                sel.binding
                  ? html`<div class="row">
                    <span class="muted">${t("bound to {handle}", { handle: sel.binding.handle })}</span>
                    <button @click=${() => this.emit(unbindProviderOp(sel.id))}>${t("unbind")}</button>
                  </div>`
                  : ""
              }
            </div>
          `
          : ""
      }

      ${
        !isRoot
          ? html`
            <div class="grp">
              <h3>${t("Structure")}</h3>
              <div class="row">
                <label>${t("move to:")}</label>
                <select aria-label=${t("choose parent…")} @change=${(e: Event) => {
                  const pid = (e.target as HTMLSelectElement).value;
                  const target = moveTargets(head.root, sel).find((c) => c.id === pid);
                  if (!target) return;
                  this.emit(moveNodeOp(sel.id, target));
                  (e.target as HTMLSelectElement).selectedIndex = 0;
                }}>
                  <option value="">${t("choose parent…")}</option>
                  ${moveTargets(head.root, sel).map((c) => html`<option value=${c.id}>${c.id} (${nodeTitle(c)})</option>`)}
                </select>
                <button style="border-color:var(--gx-red);color:var(--gx-red)" @click=${() => this.emit(removeNodeOp(sel.id))}>${t("remove node")}</button>
              </div>
            </div>
          `
          : ""
      }
    `;
  }
}
