import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { type LayoutNode, sampleDataFor } from "@genui/shared";
import "@genui/widgets-lit"; // side-effect: registers the gx-* custom elements
import { rendererTag } from "@genui/widgets-lit";
import { LitElement, css, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { html, unsafeStatic } from "lit/static-html.js";
import { tokens } from "./tokens.js";

// Live WYSIWYG preview of a blueprint: the container/slot tree is projected onto
// a 12-column grid at render time (absolute coordinates are never persisted) and
// each widget is rendered by the SAME gx-* components the studio/embed use, fed
// deterministic sample data. Updates instantly as operations change the head, and
// renders any version (scrub/inspect) too. Unknown component types degrade to a
// labeled tile via the renderer registry's fallback path.
@customElement("preview-canvas")
export class PreviewCanvas extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      .surface {
        background: var(--gx-bg, #0e1116);
        border: 1px solid var(--gx-border);
        border-radius: 10px;
        padding: 14px;
        container-type: inline-size;
      }
      .grid { display: grid; grid-template-columns: repeat(12, 1fr); gap: 12px; align-content: start; }
      .col { display: flex; flex-direction: column; gap: 12px; }
      .card {
        background: var(--gx-panel);
        border: 1px solid var(--gx-border);
        border-radius: 8px;
        overflow: hidden;
        display: flex;
        flex-direction: column;
        min-width: 0;
      }
      .card > .title { font-size: 12px; font-weight: 600; color: var(--gx-text); padding: 8px 10px 0; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
      .title .tag { font-size: 9px; font-weight: 600; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--gx-border); color: var(--gx-text-dim); text-transform: uppercase; letter-spacing: 0.04em; }
      .title .tag.live { color: var(--gx-green); border-color: var(--gx-green); }
      .title .tag.err { color: var(--gx-amber); border-color: var(--gx-amber); }
      .card > .body { padding: 6px 10px 10px; flex: 1; min-height: 0; }
      .body.metric, .body.status { height: 84px; }
      .body.chart { height: 190px; }
      .body.table { height: 210px; }
      .fallback { display: grid; place-items: center; height: 100%; color: var(--gx-text-dim); font-size: 12px; }
      .empty { color: var(--gx-text-dim); padding: 30px; text-align: center; }
    `,
  ];

  @property({ attribute: false }) root?: LayoutNode;
  /** handle → live CanonicalDataShape (from executeBlueprint); absent ⇒ sample. */
  @property({ attribute: false }) hydrated?: Record<string, unknown>;
  constructor() {
    super();
    localized(this);
  }

  private bodyClass(component: string): string {
    if (component === "timeseries_chart" || component === "bar_chart") return "chart";
    if (component === "data_table") return "table";
    if (component === "status_card") return "status";
    return "metric";
  }

  private renderWidget(node: Extract<LayoutNode, { kind: "widget" }>): unknown {
    const title = (node.props.title as string) || node.component.name;
    const tag = rendererTag(node.component.name);
    // Live hydrated data for a bound handle wins; otherwise deterministic sample.
    const handle = node.binding?.opaqueHandle;
    const live = handle ? this.hydrated?.[handle] : undefined;
    const data = live ?? sampleDataFor(node.component.name, title);
    const body = tag
      ? html`<${unsafeStatic(tag)} .data=${data}></${unsafeStatic(tag)}>`
      : html`<div class="fallback">no renderer for "${node.component.name}"</div>`;
    return html`
      <div class="card">
        <div class="title">
          <span>${title}</span>
          ${live ? html`<span class="tag live">${t("live")}</span>` : handle ? html`<span class="tag err">${t("no data")}</span>` : html`<span class="tag">${t("sample")}</span>`}
        </div>
        <div class="body ${this.bodyClass(node.component.name)}">${body}</div>
      </div>
    `;
  }

  private renderNode(node: LayoutNode): unknown {
    if (node.kind === "widget") return this.renderWidget(node);
    // Column → vertical stack; row/grid → 12-col grid with per-child spans.
    const isStack = node.direction === "column";
    const children = node.children.map((c) => {
      const span = Math.min(12, Math.max(1, c.span));
      const style = isStack ? "" : `grid-column: span ${span};`;
      return html`<div style=${style} class="cell">${this.renderNode(c)}</div>`;
    });
    return html`<div class=${isStack ? "col" : "grid"}>${children}</div>`;
  }

  render() {
    if (!this.root) return html`<div class="empty">No blueprint loaded.</div>`;
    if (this.root.kind === "container" && this.root.children.length === 0) {
      return html`<div class="surface"><div class="empty">This blueprint is empty — add widgets to see them here.</div></div>`;
    }
    return html`<div class="surface">${this.renderNode(this.root)}</div>${nothing}`;
  }
}
