import { messageOf } from "@genui/i18n";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import {
  type AuthoringBinding,
  type CanonicalDataShape,
  type FilterSpec,
  type FilterValue,
  type GridPosition,
  type PublicLayoutSchema,
  type TimeRange,
  type ToolCatalogEntry,
  type UIComponent,
  groupByView,
} from "@genui/shared";
import type { HydrationController, HydrationState } from "@genui/ui-sdk";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import "./filter-bar.js";
import "./widget-frame.js";
import type { CellMetrics } from "./widget-frame.js";

const ROW_HEIGHT = 72;
const GAP = 12;

// The schema-driven canvas: a 12-column CSS grid rendering UIComponents at
// their (x, y, w, h) coordinates. Live mode hydrates via the batching
// controller (with an IntersectionObserver gating P2 widgets); frozen mode
// (snapshot shares) renders a static handle→shape map with no network at all.

@customElement("canvas-grid")
export class CanvasGrid extends LitElement {
  @property({ attribute: false }) layout: PublicLayoutSchema | null = null;
  @property({ attribute: false }) hydration: HydrationController | null = null;
  @property({ attribute: false }) frozenData: Record<string, CanonicalDataShape> | null = null;
  @property({ type: Boolean }) editMode = false;
  /** Flow 2: developer bindings + tool catalog for no-code remap, comment counts. */
  @property({ attribute: false }) bindings: Map<string, AuthoringBinding> = new Map();
  @property({ attribute: false }) catalog: ToolCatalogEntry[] = [];
  @property({ attribute: false }) commentCounts: Map<string, number> = new Map();
  @property({ type: Boolean }) commentsMode = false;
  /** Component currently referenced in the chat composer. */
  @property() selectedComponent: string | null = null;
  /**
   * The surface renders its own time-range picker (the studio's top bar), so the
   * filter bar omits the window control rather than showing a second one.
   */
  @property({ type: Boolean }) hostTimeRange = false;
  @state() private ghost: (GridPosition & { forId: string }) | null = null;
  @state() private cell: CellMetrics = { colWidth: 80, rowHeight: ROW_HEIGHT, gap: GAP };
  /** Current step index per wizard view (by view id) — client-side pagination
   * over a generated wizard view's components. */
  @state() private wizardStep: Record<string, number> = {};

  constructor() {
    super();
    localized(this);
  }

  private unsubs: (() => void)[] = [];
  private ro?: ResizeObserver;
  private io?: IntersectionObserver;

  static styles = css`
    :host {
      display: block;
      padding: 18px;
      overflow-y: auto;
      flex: 1;
      /* Allow the flex item to shrink below its content height so it scrolls
         internally instead of pushing the pinned history drawer off-screen. */
      min-height: 0;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(12, 1fr);
      grid-auto-rows: ${ROW_HEIGHT}px;
      gap: ${GAP}px;
      position: relative;
      min-height: 100%;
      align-content: start;
    }
    .grid.edit {
      background-image:
        repeating-linear-gradient(
          to bottom,
          transparent 0,
          transparent ${ROW_HEIGHT}px,
          var(--gx-grid) ${ROW_HEIGHT}px,
          var(--gx-grid) ${ROW_HEIGHT + GAP}px
        );
    }
    .ghost {
      border: 2px dashed var(--gx-accent);
      border-radius: var(--gx-radius);
      background: var(--gx-accent-soft);
      pointer-events: none;
      z-index: 15;
    }
    .empty {
      grid-column: 1 / -1;
      color: var(--gx-text-dim);
      text-align: center;
      padding: 60px 0;
    }
    /* Multi-view layouts (forms/wizards/docs/extra grids). Absent for a plain
       dashboard, which renders a single bare grid exactly as before. */
    .views {
      display: flex;
      flex-direction: column;
      gap: 24px;
    }
    .view-title {
      margin: 0 0 10px;
      font-size: 14px;
      font-weight: 600;
      color: var(--gx-text);
    }
    .stack {
      display: flex;
      flex-direction: column;
      gap: ${GAP}px;
    }
    .stack > widget-frame {
      display: block;
      min-height: ${ROW_HEIGHT}px;
    }
    /* Wizard view: one section (component) at a time with step navigation. */
    .wizard {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .wizard-progress {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .wstep {
      height: 4px;
      width: 28px;
      border-radius: 999px;
      background: var(--gx-border);
    }
    .wstep.done,
    .wstep.on {
      background: var(--gx-accent);
    }
    .wcount {
      margin-inline-start: 8px;
      font-size: 12px;
      color: var(--gx-text-dim);
    }
    .wizard-body > widget-frame {
      display: block;
      min-height: ${ROW_HEIGHT}px;
    }
    .wizard-nav {
      display: flex;
      justify-content: space-between;
      gap: 10px;
    }
    .wizard-nav button {
      border-radius: 10px;
      padding: 8px 18px;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
      border: none;
      background: var(--gx-accent);
      color: #fff;
    }
    .wizard-nav button.ghost {
      background: none;
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      font-weight: 500;
    }
    .wizard-nav button:disabled {
      opacity: 0.5;
      cursor: default;
    }
  `;

  connectedCallback(): void {
    super.connectedCallback();
    this.ro = new ResizeObserver(() => this.measure());
    this.ro.observe(this);
  }

  disconnectedCallback(): void {
    this.ro?.disconnect();
    this.io?.disconnect();
    for (const u of this.unsubs) u();
    super.disconnectedCallback();
  }

  protected willUpdate(): void {
    // (Re)subscribe to hydration state for every visible handle.
    for (const u of this.unsubs) u();
    this.unsubs = [];
    if (this.hydration && this.layout) {
      for (const c of this.layout.components) {
        if (c.opaqueHandle !== undefined) {
          this.unsubs.push(
            this.hydration.stateFor(c.opaqueHandle).subscribe(() => this.requestUpdate())
          );
        }
      }
    }
  }

  protected updated(): void {
    this.measure();
    this.wireLazyObserver();
    this.requestHydration();
  }

  private measure(): void {
    const grid = this.shadowRoot?.querySelector(".grid");
    if (!grid) return;
    const width = grid.getBoundingClientRect().width;
    const colWidth = (width - GAP * 11) / 12;
    if (Math.abs(colWidth - this.cell.colWidth) > 0.5) {
      this.cell = { colWidth, rowHeight: ROW_HEIGHT, gap: GAP };
    }
  }

  private requestHydration(): void {
    if (!this.hydration || !this.layout || this.frozenData) return;
    for (const c of this.layout.components) {
      if (c.opaqueHandle !== undefined) {
        this.hydration.request(c.id, c.opaqueHandle, c.priority);
      }
    }
  }

  private wireLazyObserver(): void {
    this.io?.disconnect();
    if (!this.hydration || this.frozenData) return;
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            const handle = (e.target as HTMLElement).dataset.handle;
            if (handle !== undefined) this.hydration?.markVisible(handle);
          }
        }
      },
      { root: this, threshold: 0.05 }
    );
    for (const el of this.shadowRoot?.querySelectorAll("[data-handle]") ?? []) {
      this.io.observe(el);
    }
  }

  private stateFor(c: UIComponent): HydrationState {
    if (this.frozenData) {
      const data = c.opaqueHandle !== undefined ? this.frozenData[c.opaqueHandle] : undefined;
      return data ? { status: "ready", data } : { status: "error", error: "not in snapshot" };
    }
    if (this.hydration && c.opaqueHandle !== undefined) {
      return this.hydration.stateFor(c.opaqueHandle).get();
    }
    return { status: "idle" };
  }

  render() {
    const layout = this.layout;
    if (!layout) return nothing;
    const groups = groupByView(layout);
    const filters = this.renderFilters(layout);
    // Fast path — a plain dashboard (single implicit grid) renders exactly as
    // before, byte-for-byte, so nothing about the dashboard canvas changes.
    if (groups.length === 1 && groups[0].view.kind === "grid") {
      return html`${filters}${this.renderGrid(groups[0].components)}`;
    }
    // Multi-view / non-grid layouts: one section per view.
    return html`
      ${filters}
      <div class="views">
        ${groups.map(
          (g) => html`
            <section class="view view-${g.view.kind}">
              ${g.view.title ? html`<h3 class="view-title">${messageOf(g.view.title)}</h3>` : nothing}
              ${
                g.view.kind === "grid"
                  ? this.renderGrid(g.components)
                  : g.view.kind === "wizard"
                    ? this.renderWizard(g.view.id, g.components)
                    : this.renderStack(g.components)
              }
            </section>
          `
        )}
      </div>
    `;
  }

  /**
   * The page-level filter bar, from the catalogue captured at generation.
   *
   * Suppressed in two cases. A FROZEN snapshot has no live tool behind it, so a
   * filter would be a control that cannot do anything. And a layout the composer
   * gave its own `controls` widget already has a filter panel placed deliberately
   * in the grid; two panels would fight over the same `params` map, each clobbering
   * the other's selection on the next hydrate.
   */
  private renderFilters(layout: PublicLayoutSchema) {
    const specs = layout.filters?.dashboard ?? [];
    if (specs.length === 0 || this.frozenData) return nothing;
    if (layout.components.some((c) => c.config?.controls !== undefined)) return nothing;
    return html`<filter-bar
      .specs=${specs}
      .timeRange=${layout.timeRange}
      .showTimeRange=${!this.hostTimeRange}
      @time-range-change=${(e: CustomEvent<TimeRange>) => this.hydration?.setTimeRange(e.detail)}
    ></filter-bar>`;
  }

  /** A widget's OWN filters: the ones no sibling accepts, so the page-level bar
   * has no control for them. Dashboard-scope specs are excluded deliberately —
   * they belong to the bar, and offering the same dimension in two places invites
   * a viewer to set it twice, differently. */
  private widgetFilters(c: UIComponent): FilterSpec[] {
    const specs = this.layout?.filters?.byComponent[c.id] ?? [];
    return specs.filter((s) => s.scope === "widget" && s.control === "param");
  }

  /** Handled here rather than bubbled to each surface: per-widget overrides live
   * in the hydration controller, which the canvas already holds, so every surface
   * (studio, share, public embed) gets widget filters without wiring anything. */
  private onWidgetFilter = (e: Event): void => {
    e.stopPropagation();
    const { componentId, opaqueHandle, params } = (
      e as CustomEvent<{
        componentId: string;
        opaqueHandle: string;
        params: Record<string, FilterValue>;
      }>
    ).detail;
    this.hydration?.setComponentParams(componentId, opaqueHandle, params);
  };

  private widget(c: UIComponent, style: string) {
    return html`
      <widget-frame
        data-handle=${c.opaqueHandle ?? ""}
        style=${style}
        .component=${c}
        .hydration=${this.stateFor(c)}
        .editMode=${this.editMode}
        .cell=${this.cell}
        .binding=${this.bindings.get(c.id)}
        .catalog=${this.catalog}
        .commentCount=${this.commentCounts.get(c.id) ?? 0}
        .commentsMode=${this.commentsMode}
        .selected=${c.id === this.selectedComponent}
        .filters=${this.frozenData ? [] : this.widgetFilters(c)}
        @widget-filter-change=${this.onWidgetFilter}
      ></widget-frame>
    `;
  }

  private renderGrid(components: UIComponent[]) {
    return html`
      <div class="grid ${this.editMode ? "edit" : ""}" @drag-preview=${this.onDragPreview}>
        ${
          components.length === 0
            ? html`<div class="empty">${t("No widgets — ask the agent to add some.")}</div>`
            : nothing
        }
        ${repeat(
          components,
          (c) => c.id,
          (c) =>
            this.widget(
              c,
              `grid-column: ${c.position.x + 1} / span ${Math.min(c.position.w, 12 - c.position.x)}; grid-row: ${c.position.y + 1} / span ${c.position.h};`
            )
        )}
        ${
          this.ghost
            ? html`<div
              class="ghost"
              style="grid-column: ${this.ghost.x + 1} / span ${this.ghost.w}; grid-row: ${this.ghost.y + 1} / span ${this.ghost.h};"
            ></div>`
            : nothing
        }
      </div>
    `;
  }

  // Non-grid view (form/wizard/doc/stack): components in document order, each
  // full-width — a generic layout that renders any widget without a grid.
  private renderStack(components: UIComponent[]) {
    return html`
      <div class="stack">
        ${
          components.length === 0
            ? html`<div class="empty">${t("No content.")}</div>`
            : repeat(
                components,
                (c) => c.id,
                (c) => this.widget(c, "")
              )
        }
      </div>
    `;
  }

  // Wizard view: paginate the view's components one at a time with Back/Next and
  // a progress bar. Presentational only (static generated content) — navigation
  // just shows/hides sections client-side; the hidden steps hydrate lazily when
  // first shown.
  private renderWizard(viewId: string, components: UIComponent[]) {
    if (components.length === 0) return html`<div class="empty">${t("No steps.")}</div>`;
    const idx = Math.min(this.wizardStep[viewId] ?? 0, components.length - 1);
    const current = components[idx];
    const last = idx === components.length - 1;
    return html`
      <div class="wizard">
        <div class="wizard-progress">
          ${components.map((_, i) => html`<span class="wstep ${i === idx ? "on" : ""} ${i < idx ? "done" : ""}"></span>`)}
          <span class="wcount">${t("Step {step} of {total}", { step: idx + 1, total: components.length })}</span>
        </div>
        <div class="wizard-body">${this.widget(current, "")}</div>
        <div class="wizard-nav">
          <button class="ghost" ?disabled=${idx === 0} @click=${() => this.setWizardStep(viewId, idx - 1)}>${t("Back")}</button>
          ${
            last
              ? nothing
              : html`<button @click=${() => this.setWizardStep(viewId, idx + 1)}>${t("Next")}</button>`
          }
        </div>
      </div>
    `;
  }

  private setWizardStep(viewId: string, i: number): void {
    this.wizardStep = { ...this.wizardStep, [viewId]: i };
  }

  private onDragPreview = (e: Event): void => {
    const detail = (e as CustomEvent<GridPosition | null>).detail;
    const target = e.target as HTMLElement;
    const forId = (target as { component?: UIComponent }).component?.id ?? "";
    this.ghost = detail ? { ...detail, forId } : null;
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "canvas-grid": CanvasGrid;
  }
}
