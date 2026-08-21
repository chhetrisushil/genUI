import { type MessageLike, messageOf } from "@genui/i18n";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import {
  type Blueprint,
  type ContainerNode,
  type LayoutNode,
  type Operation,
  orderKeyAfterAll,
  orderKeyBetween,
  walk,
} from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { client } from "../api.js";
import { tokens } from "./tokens.js";

const COMPONENTS = ["metric_card", "timeseries_chart", "bar_chart", "data_table", "status_card"];

function nid(): string {
  return `n_${crypto.randomUUID().replaceAll("-", "").slice(0, 8)}`;
}

// The operation palette. Every button emits a semantic Operation (never a state
// diff) scoped to the selected node — the same closed vocabulary the server
// validates and the merge/replay engine consumes.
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
    `,
  ];

  @property({ attribute: false }) head?: Blueprint;
  @property() selectedId = "";
  @state() private widgetTitle = "";
  @state() private handle = "";
  /** Live tools bindable to the selected widget (built-in = instant, else reshape). */
  @state() private tools: { name: string; description: string; builtin: boolean }[] = [];
  constructor() {
    super();
    localized(this);
  }

  private toolsFor = "";

  updated() {
    const sel = this.selected;
    if (sel?.kind === "widget" && sel.component.name !== this.toolsFor) {
      this.toolsFor = sel.component.name;
      this.tools = [];
      const forType = sel.component.name;
      void client
        .compatibleTools(forType)
        .then((r) => {
          if (this.toolsFor === forType) this.tools = r.tools;
        })
        .catch(() => {});
    }
  }

  private get selected(): LayoutNode | undefined {
    if (!this.head) return undefined;
    let found: LayoutNode | undefined;
    walk(this.head.layout, (n) => {
      if (n.id === this.selectedId) found = n;
    });
    return found;
  }

  private get containers(): ContainerNode[] {
    const out: ContainerNode[] = [];
    if (this.head) walk(this.head.layout, (n) => n.kind === "container" && out.push(n));
    return out;
  }

  private emit(op: Operation) {
    this.dispatchEvent(new CustomEvent("apply-op", { detail: op, bubbles: true, composed: true }));
  }

  private addWidget(component: string) {
    const parent = this.selected;
    if (!parent || parent.kind !== "container") return;
    const order = orderKeyAfterAll(parent.children);
    this.emit({
      type: "insertNode",
      parentId: parent.id,
      node: {
        id: nid(),
        order,
        kind: "widget",
        span: 6,
        component: { name: component, version: "1.0.0" },
        props: this.widgetTitle ? { title: this.widgetTitle } : {},
      },
    });
    this.widgetTitle = "";
  }

  private addContainer(direction: "row" | "column" | "grid") {
    const parent = this.selected;
    if (!parent || parent.kind !== "container") return;
    this.emit({
      type: "insertNode",
      parentId: parent.id,
      node: {
        id: nid(),
        order: orderKeyAfterAll(parent.children),
        kind: "container",
        direction,
        span: 12,
        children: [],
      },
    });
  }

  render() {
    const sel = this.selected;
    if (!this.head) return html`<p class="muted">${t("Load a blueprint to edit.")}</p>`;
    if (!sel) return html`<p class="muted">${t("Select a node in the tree to act on it.")}</p>`;
    const isContainer = sel.kind === "container";
    const isRoot = sel.id === this.head.layout.id;
    return html`
      <div class="grp">
        <label>${t("Selected:")} <span class="mono">${sel.id}</span> (${sel.kind})</label>
      </div>

      ${
        isContainer
          ? html`
            <div class="grp">
              <h3>${t("Insert under this container")}</h3>
              <div class="row">
                <input class="full" placeholder=${t("widget title (optional)")} .value=${this.widgetTitle} @input=${(e: Event) => (this.widgetTitle = (e.target as HTMLInputElement).value)} />
              </div>
              <div class="row">
                ${COMPONENTS.map((c) => html`<button @click=${() => this.addWidget(c)}>+ ${c}</button>`)}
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
        sel.kind === "widget"
          ? html`
            <div class="grp">
              <h3>${t("Widget props & binding")}</h3>
              <div class="row">
                <input class="full" placeholder=${t("set title")} .value=${messageOf((sel.props.title as MessageLike | undefined) ?? "")} @change=${(e: Event) => this.emit({ type: "setProps", nodeId: sel.id, patch: { title: (e.target as HTMLInputElement).value } })} />
              </div>
              <div class="row">
                <label>${t("live data:")}</label>
                <select ?disabled=${this.tools.length === 0} @change=${(e: Event) => {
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
              <div class="row">
                <input placeholder=${t("or opaque handle e.g. OPQ_1")} .value=${this.handle} @input=${(e: Event) => (this.handle = (e.target as HTMLInputElement).value)} />
                <button ?disabled=${this.handle.trim() === ""} @click=${() => {
                  this.emit({
                    type: "bindProvider",
                    nodeId: sel.id,
                    opaqueHandle: this.handle.trim(),
                    priority: "P1",
                  });
                  this.handle = "";
                }}>${t("bind provider")}</button>
              </div>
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
                <select @change=${(e: Event) => {
                  const pid = (e.target as HTMLSelectElement).value;
                  const target = this.containers.find((c) => c.id === pid);
                  if (!target || pid === sel.id) return;
                  this.emit({
                    type: "moveNode",
                    nodeId: sel.id,
                    newParentId: pid,
                    newOrder: orderKeyBetween(orderKeyAfterAll(target.children), null),
                  });
                  (e.target as HTMLSelectElement).selectedIndex = 0;
                }}>
                  <option value="">${t("choose parent…")}</option>
                  ${this.containers.filter((c) => c.id !== sel.id).map((c) => html`<option value=${c.id}>${c.id} (${c.direction})</option>`)}
                </select>
                <button style="border-color:var(--gx-red);color:var(--gx-red)" @click=${() => this.emit({ type: "removeNode", nodeId: sel.id })}>${t("remove node")}</button>
              </div>
            </div>
          `
          : ""
      }
    `;
  }
}
