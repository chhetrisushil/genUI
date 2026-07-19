import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { GridPosition, HydrationPriority, UIComponent } from "@genui/shared";
import type { HydrationState } from "@genui/ui-sdk";

// The widget chrome: title bar, WHAT/priority tags, loading/error states, and
// (in edit mode) drag + 4-corner resize with grid snapping. Emits:
//   layout-op    {op}                — a committed move/resize/configure/remove
//   drag-preview {position | null}   — live snapped ghost rect while dragging

export interface CellMetrics {
  colWidth: number;
  rowHeight: number;
  gap: number;
}

type DragKind = "move" | "resize";

@customElement("widget-frame")
export class WidgetFrame extends LitElement {
  @property({ attribute: false }) component!: UIComponent;
  @property({ attribute: false }) hydration: HydrationState = { status: "idle" };
  @property({ type: Boolean }) editMode = false;
  @property({ attribute: false }) cell: CellMetrics = { colWidth: 80, rowHeight: 72, gap: 12 };
  @state() private dragging = false;
  @state() private configOpen = false;

  static styles = css`
    :host {
      display: flex;
      flex-direction: column;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: var(--gx-radius);
      overflow: visible;
      position: relative;
      height: 100%;
      transition: box-shadow 0.15s, border-color 0.15s;
    }
    :host([data-dragging]) {
      opacity: 0.75;
      z-index: 20;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.5);
    }
    .bar {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 9px 12px 7px;
      flex: none;
      min-height: 20px;
    }
    .bar.editable {
      cursor: grab;
    }
    .title {
      font-size: 12px;
      font-weight: 600;
      color: var(--gx-text-dim);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tag {
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.06em;
      border-radius: 4px;
      padding: 1px 5px;
      flex: none;
    }
    .tag.what {
      color: var(--gx-accent);
      background: var(--gx-accent-soft);
    }
    .tag.repaired {
      color: #fbbf24;
      background: rgba(251, 191, 36, 0.12);
    }
    .spacer {
      flex: 1;
    }
    .actions {
      display: flex;
      gap: 2px;
      opacity: 0;
      transition: opacity 0.15s;
    }
    :host(:hover) .actions {
      opacity: 1;
    }
    .actions button {
      background: none;
      border: none;
      color: var(--gx-text-dim);
      cursor: pointer;
      font-size: 12px;
      border-radius: 5px;
      padding: 2px 5px;
    }
    .actions button:hover {
      color: var(--gx-text);
      background: var(--gx-panel-2);
    }
    .body {
      flex: 1;
      min-height: 0;
      padding: 0 6px 6px;
      position: relative;
    }
    .skeleton {
      height: 100%;
      border-radius: 8px;
      background: linear-gradient(100deg, var(--gx-panel-2) 40%, #232a33 50%, var(--gx-panel-2) 60%);
      background-size: 200% 100%;
      animation: shimmer 1.4s infinite linear;
    }
    @keyframes shimmer {
      to {
        background-position: -200% 0;
      }
    }
    .error {
      display: flex;
      height: 100%;
      align-items: center;
      justify-content: center;
      color: #f87171;
      font-size: 12px;
      text-align: center;
      padding: 12px;
    }
    .handle {
      position: absolute;
      width: 14px;
      height: 14px;
      z-index: 5;
    }
    .handle.se {
      right: -3px;
      bottom: -3px;
      cursor: nwse-resize;
      border-right: 2px solid var(--gx-accent);
      border-bottom: 2px solid var(--gx-accent);
      border-radius: 0 0 6px 0;
      opacity: 0;
    }
    :host(:hover) .handle.se {
      opacity: 0.9;
    }
    .popover {
      position: absolute;
      top: 32px;
      right: 8px;
      z-index: 30;
      background: var(--gx-panel-2);
      border: 1px solid var(--gx-border);
      border-radius: 10px;
      padding: 12px;
      width: 220px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
      font-size: 12px;
    }
    .popover label {
      display: block;
      color: var(--gx-text-dim);
      margin: 8px 0 3px;
      font-size: 11px;
    }
    .popover input,
    .popover select {
      width: 100%;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 6px;
      padding: 5px 8px;
      font: inherit;
      font-size: 12px;
    }
  `;

  render() {
    const c = this.component;
    return html`
      <div
        class="bar ${this.editMode ? "editable" : ""}"
        @pointerdown=${this.editMode ? (e: PointerEvent) => this.startDrag(e, "move") : nothing}
      >
        ${c.role === "what" ? html`<span class="tag what">PRIMARY</span>` : nothing}
        <span class="title">${c.title ?? c.id}</span>
        ${this.hydration.status === "ready" && this.hydration.repaired
          ? html`<span class="tag repaired" title="The data mapping was auto-repaired after a backend change">REPAIRED</span>`
          : nothing}
        <span class="spacer"></span>
        ${this.editMode
          ? html`<span class="actions">
              <button title="Configure" @click=${(e: Event) => { e.stopPropagation(); this.configOpen = !this.configOpen; }} @pointerdown=${(e: Event) => e.stopPropagation()}>⚙</button>
              <button title="Remove" @pointerdown=${(e: Event) => e.stopPropagation()} @click=${() => this.emitOp({ op: "remove", componentId: c.id })}>✕</button>
            </span>`
          : nothing}
      </div>
      <div class="body">${this.renderBody()}</div>
      ${this.editMode
        ? html`<div class="handle se" @pointerdown=${(e: PointerEvent) => this.startDrag(e, "resize")}></div>`
        : nothing}
      ${this.configOpen ? this.renderConfig() : nothing}
    `;
  }

  private renderBody() {
    const h = this.hydration;
    if (h.status === "error") return html`<div class="error">⚠ ${h.error}</div>`;
    if (h.status !== "ready") return html`<div class="skeleton"></div>`;
    const data = h.data;
    switch (this.component.type) {
      case "timeseries_chart":
        return html`<gx-timeseries .data=${data}></gx-timeseries>`;
      case "bar_chart":
        return html`<gx-bar-chart .data=${data}></gx-bar-chart>`;
      case "metric_card":
        return html`<gx-metric-card .data=${data}></gx-metric-card>`;
      case "data_table":
        return html`<gx-data-table .data=${data}></gx-data-table>`;
      case "status_card":
        return html`<gx-status-card .data=${data}></gx-status-card>`;
      default:
        return html`<div class="error">unknown widget type</div>`;
    }
  }

  private renderConfig() {
    const c = this.component;
    return html`
      <div class="popover" @pointerdown=${(e: Event) => e.stopPropagation()}>
        <label>Title</label>
        <input
          .value=${c.title ?? ""}
          @change=${(e: Event) =>
            this.emitOp({
              op: "configure",
              componentId: c.id,
              config: {},
              title: (e.target as HTMLInputElement).value,
            })}
        />
        <label>Hydration priority</label>
        <select
          .value=${c.priority}
          @change=${(e: Event) =>
            this.emitOp({
              op: "configure",
              componentId: c.id,
              config: {},
              priority: (e.target as HTMLSelectElement).value as HydrationPriority,
            })}
        >
          <option value="P0" ?selected=${c.priority === "P0"}>P0 — immediate</option>
          <option value="P1" ?selected=${c.priority === "P1"}>P1 — batched</option>
          <option value="P2" ?selected=${c.priority === "P2"}>P2 — lazy (on scroll)</option>
        </select>
        <label style="margin-top:10px">
          <button
            style="width:100%; background:var(--gx-panel); border:1px solid var(--gx-border); color:var(--gx-text); border-radius:6px; padding:5px; cursor:pointer"
            @click=${() => (this.configOpen = false)}
          >
            Done
          </button>
        </label>
      </div>
    `;
  }

  // ── Drag / resize (pointer events + grid snapping) ────────────────────────

  private startDrag(e: PointerEvent, kind: DragKind): void {
    if (!this.editMode || e.button !== 0) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY };
    const orig = { ...this.component.position };
    const { colWidth, rowHeight, gap } = this.cell;
    let last: GridPosition = { ...orig };
    this.dragging = true;
    this.setAttribute("data-dragging", "");

    const onMove = (ev: PointerEvent) => {
      const dx = Math.round((ev.clientX - start.x) / (colWidth + gap));
      const dy = Math.round((ev.clientY - start.y) / (rowHeight + gap));
      const next: GridPosition =
        kind === "move"
          ? {
              ...orig,
              x: clamp(orig.x + dx, 0, 12 - orig.w),
              y: Math.max(orig.y + dy, 0),
            }
          : {
              ...orig,
              w: clamp(orig.w + dx, 2, 12 - orig.x),
              h: clamp(orig.h + dy, 2, 12),
            };
      if (next.x !== last.x || next.y !== last.y || next.w !== last.w || next.h !== last.h) {
        last = next;
        this.dispatchEvent(
          new CustomEvent("drag-preview", { detail: next, bubbles: true, composed: true })
        );
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      this.dragging = false;
      this.removeAttribute("data-dragging");
      this.dispatchEvent(
        new CustomEvent("drag-preview", { detail: null, bubbles: true, composed: true })
      );
      if (last.x !== orig.x || last.y !== orig.y || last.w !== orig.w || last.h !== orig.h) {
        this.emitOp(
          kind === "move"
            ? { op: "move", componentId: this.component.id, x: last.x, y: last.y }
            : { op: "resize", componentId: this.component.id, ...last }
        );
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  private emitOp(op: unknown): void {
    this.dispatchEvent(new CustomEvent("layout-op", { detail: op, bubbles: true, composed: true }));
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

declare global {
  interface HTMLElementTagNameMap {
    "widget-frame": WidgetFrame;
  }
}
