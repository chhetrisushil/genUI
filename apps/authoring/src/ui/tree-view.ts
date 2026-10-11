import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { ExperienceNode } from "../api.js";
import { isContainer, nodeTitle } from "../model.js";
import { tokens } from "./tokens.js";

// Renders the Experience's container / widget tree. Selecting a node scopes the operation panel
// (insert-under, title, bind, move, remove).
@customElement("tree-view")
export class TreeView extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      ul { list-style: none; margin: 0; padding-inline-start: 14px; }
      li { margin: 2px 0; }
      .node {
        display: inline-flex; align-items: center; gap: 8px;
        padding: 3px 8px; border-radius: 6px; cursor: pointer;
        border: 1px solid transparent;
      }
      .node:hover { background: var(--gx-panel-2); }
      .node.selected { background: var(--gx-accent-soft); border-color: var(--gx-accent); }
      .kind { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--gx-text-dim); }
      .tag {
        font-size: 10px; padding: 1px 6px; border-radius: 999px;
        background: var(--gx-panel-2); border: 1px solid var(--gx-border);
      }
      .bound { color: var(--gx-green); border-color: var(--gx-green); }
      .id { font-family: ui-monospace, Menlo, monospace; }
    `,
  ];

  @property({ attribute: false }) root?: ExperienceNode;
  @property() selected = "";
  constructor() {
    super();
    localized(this);
  }

  private select(id: string) {
    this.dispatchEvent(
      new CustomEvent("select-node", { detail: id, bubbles: true, composed: true })
    );
  }

  private renderNode(n: ExperienceNode): unknown {
    const label = isContainer(n)
      ? html`<span class="kind">${n.title !== undefined ? `${n.direction} · ${nodeTitle(n)}` : n.direction}</span>`
      : html`<span>${nodeTitle(n)}</span>
          ${n.binding ? html`<span class="tag bound">${n.binding.handle}</span>` : html`<span class="tag muted">${t("unbound")}</span>`}`;
    return html`
      <li>
        <span class="node ${this.selected === n.id ? "selected" : ""}" @click=${() => this.select(n.id)}>
          <span class="kind">${isContainer(n) ? "▣" : "◈"}</span>
          <span class="id muted">${n.id}</span>
          ${label}
        </span>
        ${
          isContainer(n) && n.children.length > 0
            ? html`<ul>${n.children.map((c) => this.renderNode(c))}</ul>`
            : ""
        }
      </li>
    `;
  }

  render() {
    if (!this.root) return html`<p class="muted">${t("No blueprint loaded.")}</p>`;
    return html`<ul>${this.renderNode(this.root)}</ul>`;
  }
}
