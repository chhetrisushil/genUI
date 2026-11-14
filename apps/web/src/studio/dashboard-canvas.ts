import { type DashboardHydration, handleOfWidget } from "@genui/client";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { ExperienceWire, FilterValue, GridPosition, TimeRange } from "@genui/shared";
import { type DomRenderHandle, renderBlueprintDom } from "@loomwork/ui-renderer-lit/dom";
import "../lib/register-elements.js"; // registers the lu-* elements genUI draws (the filter bar's time picker too)
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import "./filter-bar.js";
import { type FrameContext, emptyFrameContext, widgetFilterMap } from "./frame-context.js";
import { dashboardRegistry } from "./genui-registry.js";
import { measureGrid } from "./grid-geometry.js";
import type { WidgetFrame } from "./widget-frame.js";
import { widgetsOf } from "./wire.js";
import { genuiContainers } from "./wizard-container.js";
import "./widget-frame.js";

const ROW_HEIGHT = 72;
const GAP = 12;

// The Blueprint canvas: `renderBlueprintDom` over the served wire, genUI's frame around every kind
// (`genuiRegistry`) and genUI's wizard chrome on the Layout role "wizard". A revision of the wire
// lands with `handle.update` (focus and typed input survive, loom-ui slice 6a). Live mode
// hydrates through the facade (a lazy P2 widget hydrates when it scrolls into view); frozen mode
// (snapshot shares) seeds a static handle → value map and touches no network at all.

@customElement("dashboard-canvas")
export class DashboardCanvas extends LitElement {
  @property({ attribute: false }) wire: ExperienceWire | null = null;
  @property({ attribute: false }) hydration: DashboardHydration | null = null;
  @property({ attribute: false }) frozenData: Record<string, unknown> | null = null;
  /** The page's live context object (mutated in place; call `refreshFrames()` after). */
  @property({ attribute: false }) frame: FrameContext = emptyFrameContext();
  /**
   * The surface renders its own time-range picker (the studio's top bar), so the filter bar omits
   * the window control rather than showing a second one.
   */
  @property({ type: Boolean }) hostTimeRange = false;
  @state() private ghost: { inline: number; block: number; width: number; height: number } | null =
    null;

  constructor() {
    super();
    localized(this);
  }

  private handle: DomRenderHandle | null = null;
  private renderedFor: DashboardHydration | null = null;
  /** The element the tree was mounted into: a re-render that replaced it strands the tree. */
  private mountedIn: HTMLElement | null = null;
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
    .wrap {
      position: relative;
      min-height: 100%;
    }
    /* loom-ui writes the grid template and each cell's lines inline; genUI owns the rhythm. */
    [data-layout] {
      gap: ${GAP}px;
    }
    [data-layout="grid"] {
      grid-auto-rows: ${ROW_HEIGHT}px;
      align-content: start;
    }
    [data-blueprint-id] > [data-layout="flex"] {
      gap: 24px;
    }
    [data-widget-id] {
      min-width: 0;
    }
    [data-layout="flex"] > [data-widget-id],
    [data-container-role] [data-widget-id] {
      min-height: ${ROW_HEIGHT}px;
    }
    /* An auto-height flow or wizard child has no definite height, so a chart sizes by aspect ratio
       of the container width. loom-ui's 16 / 9 default is ~560px at 1000px wide and ~790px at
       1400px; 3 / 1 gives ~333px and ~467px, near the old fixed height without a runaway on
       wide screens. Grid cells have a definite height and ignore this. */
    [data-layout="flex"] > [data-widget-id],
    [data-container-role] [data-widget-id] {
      --lu-chart-aspect: 3 / 1;
    }
    [data-widget-id][hidden] {
      display: none;
    }
    /* No \`display\` here: an outer rule beats the frame's own \`:host { display: flex; column }\`, and
       without the flex column the frame's \`.body\` (flex: 1) has no definite height, so a chart falls
       back to its aspect ratio and overflows the card. */
    [data-widget-id] > widget-frame {
      height: 100%;
    }
    section[aria-label] > h2 {
      margin: 0 0 10px;
      font-size: 14px;
      font-weight: 600;
      color: var(--gx-text);
    }
    .wrap.edit [data-layout="grid"] {
      background-image: repeating-linear-gradient(
        to bottom,
        transparent 0,
        transparent ${ROW_HEIGHT}px,
        var(--gx-grid) ${ROW_HEIGHT}px,
        var(--gx-grid) ${ROW_HEIGHT + GAP}px
      );
    }
    .drag-ghost {
      position: absolute;
      border: 2px dashed var(--gx-accent);
      border-radius: var(--gx-radius);
      background: var(--gx-accent-soft);
      pointer-events: none;
      z-index: 15;
    }
    .empty {
      color: var(--gx-text-dim);
      text-align: center;
      padding: 60px 0;
    }
    /* Wizard view: one section (step) at a time with step navigation. */
    [data-container-role="wizard"] {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .wizard-progress {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .wdots {
      display: inline-flex;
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
    .wizard-nav button[hidden] {
      display: none;
    }
  `;

  disconnectedCallback(): void {
    this.teardown();
    super.disconnectedCallback();
  }

  private teardown(): void {
    this.io?.disconnect();
    this.io = undefined;
    try {
      this.handle?.dispose();
    } catch (e) {
      console.warn("[genui] canvas dispose", e);
    }
    this.handle = null;
    this.renderedFor = null;
    this.mountedIn = null;
  }

  private get mount(): HTMLElement | null {
    return this.shadowRoot?.querySelector(".mount") ?? null;
  }

  /**
   * What the wire itself says about its widgets goes onto the frame context here, so every surface
   * (studio, share, experiment, public embed) gets per-widget filters and hydration priorities
   * without wiring them: the page owns the editing state, the canvas owns the wire-derived state.
   * A frozen snapshot has no live tool behind it, so it carries no widget filters.
   */
  protected willUpdate(changed: Map<string, unknown>): void {
    if (!(changed.has("wire") || changed.has("frozenData") || changed.has("frame"))) return;
    const wire = this.wire;
    const f = this.frame;
    f.filters = this.frozenData !== null ? new Map() : widgetFilterMap(wire?.dashboard.filters);
    const inventory = new Map((wire?.inventory.handles ?? []).map((h) => [h.handle, h.priority]));
    f.priorities = new Map();
    for (const w of wire ? widgetsOf(wire.blueprint) : []) {
      const h = handleOfWidget(w);
      const p = h === undefined ? undefined : inventory.get(h);
      if (p !== undefined) f.priorities.set(w.id, p);
    }
  }

  protected updated(changed: Map<string, unknown>): void {
    const mount = this.mount;
    const wire = this.wire;
    const hydration = this.hydration;
    if (mount === null || wire === null || hydration === null) {
      // Nothing to draw (the wire or the facade went away): drop the tree rather than keep one
      // subscribed to a runtime nobody shows.
      this.teardown();
      return;
    }
    if (this.handle !== null && this.mountedIn !== mount) this.teardown();
    // A new hydration facade (the history preview, a different dashboard) means a new runtime: the
    // old tree is subscribed to the old one, so it is torn down and mounted afresh.
    if (this.handle !== null && this.renderedFor !== hydration) this.teardown();
    let fresh = false;
    if (this.handle === null) {
      this.renderedFor = hydration;
      this.mountedIn = mount;
      fresh = true;
      this.handle = renderBlueprintDom(mount, wire.blueprint, {
        projectionRuntime: hydration.runtime, // the facade's runtime, never the store's private one
        executionId: hydration.store.executionId,
        registry: dashboardRegistry(this.frame),
        containers: genuiContainers(), // role "wizard" → Back/Next
        title: "none", // the page has its own header (spec §3.2, gap G1)
        onAction: (a) =>
          this.dispatchEvent(
            new CustomEvent("widget-action", { detail: a, bubbles: true, composed: true })
          ),
      });
    } else if (changed.has("wire")) {
      fresh = true;
      const report = this.handle.update(wire.blueprint);
      if (report.findings.length > 0) console.warn("[genui] recompose", report.findings);
    } else if (changed.has("frozenData")) {
      fresh = true;
    }
    if (fresh) {
      this.hydrate(wire, hydration);
      this.observeVisibility();
    }
    if (fresh || changed.has("frame")) this.touchFrames();
  }

  /** Bind the hydration facade to this wire: live loads it, frozen seeds it. */
  private hydrate(wire: ExperienceWire, hydration: DashboardHydration): void {
    const frozen = this.frozenData;
    if (frozen === null) {
      hydration.load(wire);
      return;
    }
    for (const w of widgetsOf(wire.blueprint)) {
      const handle = handleOfWidget(w);
      if (handle === undefined) continue;
      if (Object.hasOwn(frozen, handle)) hydration.seed({ [handle]: frozen[handle] });
      else
        hydration.store.setStatus(handle, {
          state: "error",
          finding: { code: "not-in-snapshot", severity: "error", message: "not in snapshot" },
        });
    }
  }

  /**
   * P2 widgets hydrate when they scroll into view: entry marks the NODE visible, exit marks it
   * hidden (keyed by node id, never by the opaque handle). Every host is re-observed after a
   * recompose, so a node whose handle changed re-reports its visibility — an already-observed
   * target would not fire again on its own (see `DashboardHydration.markHidden`).
   */
  private observeVisibility(): void {
    this.io?.disconnect();
    this.io = undefined;
    const hydration = this.hydration;
    if (hydration === null || this.frozenData !== null) return;
    this.io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const nodeId = (e.target as HTMLElement).dataset.widgetId;
          if (nodeId === undefined) continue;
          if (e.isIntersecting) hydration.markVisible(nodeId);
          else hydration.markHidden(nodeId);
        }
      },
      { root: this, threshold: 0.05 }
    );
    for (const el of this.mount?.querySelectorAll("[data-widget-id]") ?? []) this.io.observe(el);
  }

  /** The page mutated `frame` in place: every widget frame reads it on render, so ask each to. */
  refreshFrames(): void {
    this.touchFrames();
    this.requestUpdate();
  }

  private touchFrames(): void {
    for (const f of this.mount?.querySelectorAll<WidgetFrame>("widget-frame") ?? [])
      f.requestUpdate();
  }

  render() {
    const wire = this.wire;
    if (wire === null) return nothing;
    return html`
      <div
        class="wrap ${this.frame.editMode ? "edit" : ""}"
        @drag-preview=${this.onDragPreview}
        @lu-time-range=${this.onTimeRange}
        @widget-filter-change=${this.onWidgetFilter}
        @controls-change=${this.onControlsChange}
      >
        ${this.renderFilters(wire)}
        <div class="mount"></div>
        ${
          this.ghost
            ? html`<div
              class="drag-ghost"
              style="inset-inline-start:${this.ghost.inline}px;inset-block-start:${this.ghost.block}px;width:${this.ghost.width}px;height:${this.ghost.height}px"
            ></div>`
            : nothing
        }
        ${widgetsOf(wire.blueprint).length === 0 ? html`<div class="empty">${t("No widgets — ask the agent to add some.")}</div>` : nothing}
      </div>
    `;
  }

  /**
   * The page-level filter bar, from the catalogue captured at generation.
   *
   * Suppressed in two cases. A FROZEN snapshot has no live tool behind it, so a filter would be a
   * control that cannot do anything. And a layout the composer gave its own `controls` widget
   * already has a filter panel placed deliberately in the grid; two panels would fight over the
   * same `params` map, each clobbering the other's selection on the next hydrate.
   */
  private renderFilters(wire: ExperienceWire) {
    const specs = wire.dashboard.filters?.dashboard ?? [];
    if (specs.length === 0 || this.frozenData !== null) return nothing;
    if (widgetsOf(wire.blueprint).some((w) => w.kind === "GenuiControls")) return nothing;
    return html`<filter-bar
      .specs=${specs}
      .timeRange=${wire.dashboard.timeRange}
      .showTimeRange=${!this.hostTimeRange}
    ></filter-bar>`;
  }

  private onTimeRange = (e: Event): void => {
    this.hydration?.setTimeRange((e as CustomEvent<TimeRange>).detail);
  };

  /** Handled here rather than bubbled to each surface: per-widget overrides live in the hydration
   * facade, which the canvas already holds, so every surface (studio, share, public embed) gets
   * widget filters without wiring anything. */
  private onWidgetFilter = (e: Event): void => {
    e.stopPropagation();
    const { componentId, params } = (
      e as CustomEvent<{
        componentId: string;
        opaqueHandle: string;
        params: Record<string, FilterValue>;
      }>
    ).detail;
    this.hydration?.setWidgetParams(componentId, params);
  };

  /** A control panel (or the filter bar) was submitted: re-hydrate every widget that declares those params. */
  private onControlsChange = (e: Event): void => {
    this.hydration?.setParams(
      (e as CustomEvent<{ params: Record<string, FilterValue> }>).detail.params
    );
  };

  private onDragPreview = (e: Event): void => {
    const detail = (e as CustomEvent<GridPosition | null>).detail;
    const frame = e.composedPath()[0] as HTMLElement | undefined;
    const grid = frame?.parentElement?.parentElement;
    const wrap = this.shadowRoot?.querySelector(".wrap");
    if (!detail || !grid || !wrap) {
      this.ghost = null;
      return;
    }
    const m = measureGrid(grid);
    const g = grid.getBoundingClientRect();
    const w = wrap.getBoundingClientRect();
    this.ghost = {
      // Measured from the grid's inline START (the right edge when the document mirrors).
      inline:
        (getComputedStyle(grid).direction === "rtl" ? w.right - g.right : g.left - w.left) +
        detail.x * (m.colWidth + m.gap),
      block: g.top - w.top + detail.y * (m.rowHeight + m.gap),
      width: detail.w * m.colWidth + (detail.w - 1) * m.gap,
      height: detail.h * m.rowHeight + (detail.h - 1) * m.gap,
    };
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "dashboard-canvas": DashboardCanvas;
  }
}
