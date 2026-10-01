import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type {
  AuthoringBinding,
  ControlsComponentConfig,
  FilterSpec,
  FilterValue,
  FormComponentConfig,
  GridPosition,
  HydrationPriority,
  ToolCatalogEntry,
} from "@genui/shared";
import { filterFields, filterParams, hydrationErrorFor } from "@genui/shared";
import { handleOfWidget, projectValue } from "@genui/ui-sdk";
import type { Operation } from "@loom-ui/core";
import type { BindingStatus, Widget, WidgetAction } from "@loom/blueprint-runtime";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import { collectFieldValues, fieldErrorMap, formFieldStyles, renderField } from "./form-fields.js";
import { type FrameContext, emptyFrameContext } from "./frame-context.js";
import { measureGrid, placementOf } from "./grid-geometry.js";

// The widget chrome: title bar, WHAT/priority tags, loading/error states, and
// (in edit mode) drag + 4-corner resize with grid snapping. Emits:
//   layout-op    {op}                — a committed move/resize/configure/remove
//   drag-preview {position | null}   — live snapped ghost rect while dragging

type DragKind = "move" | "resize";

@customElement("widget-frame")
export class WidgetFrame extends LitElement {
  /** loom's compiled widget: id, kind, title, props, binding. */
  @property({ attribute: false }) widget!: Widget;
  @property({ attribute: false }) value: unknown = undefined;
  @property({ attribute: false }) status?: BindingStatus;
  /** The page's live context (edit mode, comments, filters, bindings, priorities). */
  @property({ attribute: false }) frame: FrameContext = emptyFrameContext();
  /** The lu-* element the body is delegated to (a genUI kind draws its own). */
  @property() tag?: string;
  @property({ attribute: false }) onAction?: (a: WidgetAction) => void;

  private get nodeId(): string {
    return this.widget.id;
  }
  private get label(): string {
    return this.widget.title ?? this.widget.id;
  }
  private get widgetRole(): unknown {
    return this.widget.props.role;
  }
  private get handle(): string | undefined {
    return handleOfWidget(this.widget);
  }
  private get priority(): HydrationPriority {
    return this.frame.priorities.get(this.nodeId) ?? "P1";
  }
  private get editMode(): boolean {
    return this.frame.editMode;
  }
  private get commentsMode(): boolean {
    return this.frame.commentsMode;
  }
  private get commentCount(): number {
    return this.frame.commentCounts.get(this.nodeId) ?? 0;
  }
  private get binding(): AuthoringBinding | undefined {
    return this.frame.bindings.get(this.nodeId);
  }
  private get catalog(): ToolCatalogEntry[] {
    return this.frame.catalog;
  }
  private get filters(): FilterSpec[] {
    return this.frame.filters.get(this.nodeId) ?? [];
  }
  /** Selected as the chat's refine context. */
  get selected(): boolean {
    return this.frame.selected === this.nodeId;
  }
  @state() private filtersOpen = false;
  /** Bumped to rebuild the filter controls at their captured defaults. */
  @state() private filterGeneration = 0;
  /** How many of this widget's filters are currently overriding its baked values. */
  @state() private filtersActive = 0;
  @state() private configOpen = false;
  @state() private configTab: "widget" | "data" = "widget";
  @state() private remapTool = "";
  @state() private remapParams = "";
  @state() private remapping = false;
  /** Inline validation errors for a form output component (field → message). */
  @state() private formErrors: Record<string, string> = {};
  /** Inline validation errors for a control-panel component (field → message). */
  @state() private controlErrors: Record<string, string> = {};

  constructor() {
    super();
    localized(this);
  }

  static styles = [
    formFieldStyles,
    css`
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
    :host([selected]) {
      border-color: var(--gx-accent);
      box-shadow: 0 0 0 2px var(--gx-accent-soft);
    }
    .bar {
      cursor: pointer;
    }
    .selected-tag {
      font-size: 9px;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: var(--gx-accent);
      background: var(--gx-accent-soft);
      border-radius: 4px;
      padding: 1px 5px;
      flex: none;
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
    /* An <h3>, reset to the bar's own type. It is a heading because that is what
       it IS — a screen reader navigates a dashboard by heading, and a title that
       is only a styled <span> leaves the whole grid as one undifferentiated run
       of text. The reset keeps it pixel-identical to the span it replaced. */
    .title {
      margin: 0;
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
    .empty {
      display: flex;
      height: 100%;
      align-items: center;
      justify-content: center;
      color: var(--gx-text-dim);
      font-size: 12px;
      text-align: center;
      padding: 12px;
    }
    /* Interactive form output component. */
    .form-widget {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding: 10px 8px 4px;
      max-width: 520px;
    }
    .form-widget .form-submit {
      align-self: flex-start;
      background: var(--gx-accent);
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 8px 16px;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      margin-top: 2px;
    }
    /* Interactive control panel: a horizontal filter/parameter bar. */
    .controls-widget {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: 12px;
      padding: 10px 8px 4px;
    }
    .controls-widget .controls-fields {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      flex: 1;
    }
    .controls-widget .form-submit {
      background: var(--gx-accent);
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 8px 16px;
      font: inherit;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    .handle {
      position: absolute;
      width: 14px;
      height: 14px;
      z-index: 5;
    }
    .handle.se {
      inset-inline-end: -3px;
      bottom: -3px;
      cursor: nwse-resize;
      border-inline-end: 2px solid var(--gx-accent);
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
      inset-inline-end: 8px;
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
    .popover select,
    .popover textarea {
      width: 100%;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      color: var(--gx-text);
      border-radius: 6px;
      padding: 5px 8px;
      font: inherit;
      font-size: 12px;
      box-sizing: border-box;
    }
    .popover textarea.params {
      font-family: ui-monospace, Menlo, monospace;
      min-height: 68px;
      resize: vertical;
    }
    .tabs {
      display: flex;
      gap: 4px;
      margin-bottom: 8px;
    }
    .tabs button {
      flex: 1;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      border-radius: 6px;
      padding: 5px;
      font: inherit;
      font-size: 11px;
      cursor: pointer;
    }
    .tabs button.on {
      background: var(--gx-accent-soft);
      color: var(--gx-text);
      border-color: var(--gx-accent);
    }
    .pin {
      background: none;
      border: none;
      color: var(--gx-text-dim);
      cursor: pointer;
      font-size: 11px;
      border-radius: 5px;
      padding: 2px 5px;
    }
    .pin.has {
      color: var(--gx-accent);
    }
    .pin:hover {
      background: var(--gx-panel-2);
    }
    /* Per-widget filter popover: the shared field styles, compacted to the
       popover's width so a select doesn't overflow it. */
    .popover.filters {
      width: 240px;
    }
    .popover.filters .ff {
      margin-bottom: 10px;
      gap: 4px;
    }
    .popover.filters .ff-label {
      font-size: 10px;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .popover.filters .ff select[multiple] {
      min-height: 72px;
    }
    /* The popover stretches its inputs to full width, which is wrong for a
       checkbox — it would take the whole row and push its own label onto the
       next line. Restore the inline box the shared field styles intend. */
    .popover.filters .ff-check {
      flex-direction: row;
      align-items: center;
      gap: 8px;
    }
    .popover.filters .ff-check input {
      width: 16px;
      height: 16px;
      flex: none;
    }
    .pop-title {
      font-size: 11px;
      font-weight: 600;
      color: var(--gx-text-dim);
      margin-bottom: 10px;
    }
    .pop-actions {
      display: flex;
      justify-content: flex-end;
      gap: 6px;
    }
    .pop-actions button {
      background: var(--gx-accent);
      color: #fff;
      border: none;
      border-radius: 7px;
      padding: 5px 12px;
      font: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }
    .pop-actions button.ghost {
      background: none;
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      font-weight: 500;
    }
  `,
  ];

  /**
   * Expose each widget as a NAMED REGION on the host element.
   *
   * A dashboard is a set of independent things to read, and without this it
   * reaches a screen reader as one flat run: no way to jump between widgets, and
   * no way to know which chart is being described. The name has to be set on the
   * HOST rather than inside — `aria-labelledby` cannot cross a shadow boundary,
   * so the title element in the shadow root is unreachable as a label target.
   *
   * Written in `updated` because the title is model-generated and changes on
   * refine, so a value captured once at connect would go stale.
   */
  updated(changed: Map<string, unknown>): void {
    super.updated(changed);
    this.setAttribute("role", "region");
    this.setAttribute("aria-label", this.label);
    this.toggleAttribute("selected", this.selected);
    // loom-ui's charts take their height from the box they are given. A grid cell is a definite
    // box; a flow container's child is auto-height, so a chart there would re-measure itself
    // without end. The canvas's stylesheet gives a chart frame outside a grid a fixed height;
    // this attribute is the only thing it needs from the frame (no style read on each update).
    // TODO(loom-ui gap G15): loom-ui's charts should size themselves in an auto-height parent.
    this.toggleAttribute(
      "data-chart",
      this.widget.kind === "TimeSeries" || this.widget.kind === "BarChart"
    );
  }

  /**
   * Only a cell placed on a grid has coordinates to drag; a flow container's (or a wizard's) child
   * has none, so it neither shows the grab cursor nor takes a drag.
   */
  private get placed(): boolean {
    return placementOf(this.parentElement) !== undefined;
  }

  render() {
    const draggable = this.editMode && this.placed;
    return html`
      <div
        class="bar ${draggable ? "editable" : ""}"
        title=${t("Click to reference this widget in chat")}
        @pointerdown=${draggable ? (e: PointerEvent) => this.startDrag(e, "move") : nothing}
        @click=${(e: MouseEvent) => this.onBarClick(e)}
      >
        ${this.widgetRole === "what" ? html`<span class="tag what">${t("PRIMARY")}</span>` : nothing}
        ${this.selected ? html`<span class="selected-tag">${t("IN CHAT")}</span>` : nothing}
        <h3 class="title">${this.label}</h3>
        ${
          this.status?.finding?.code === "repaired" && this.status.state !== "error"
            ? html`<span class="tag repaired" title=${t("The data mapping was auto-repaired after a backend change")}>${t("REPAIRED")}</span>`
            : nothing
        }
        <span class="spacer"></span>
        ${
          this.filters.length > 0
            ? html`<button
              class="pin ${this.filtersActive > 0 ? "has" : ""}"
              title=${t("Filter this widget")}
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => {
                e.stopPropagation();
                this.filtersOpen = !this.filtersOpen;
              }}
            >${this.filtersActive > 0 ? "▼" : "▽"}${this.filtersActive > 0 ? html` ${this.filtersActive}` : ""}</button>`
            : nothing
        }
        ${
          this.commentsMode || this.commentCount > 0
            ? html`<button
              class="pin ${this.commentCount > 0 ? "has" : ""}"
              title=${t("Comment on this widget")}
              @pointerdown=${(e: Event) => e.stopPropagation()}
              @click=${(e: Event) => {
                e.stopPropagation();
                this.dispatchEvent(
                  new CustomEvent("open-comments", {
                    detail: this.nodeId,
                    bubbles: true,
                    composed: true,
                  })
                );
              }}
            >💬${this.commentCount > 0 ? html` ${this.commentCount}` : ""}</button>`
            : nothing
        }
        ${
          this.editMode
            ? html`<span class="actions">
              <button title=${t("Configure")} @click=${(e: Event) => {
                e.stopPropagation();
                this.configOpen = !this.configOpen;
              }} @pointerdown=${(e: Event) => e.stopPropagation()}>⚙</button>
              <button title=${t("Remove")} @pointerdown=${(e: Event) => e.stopPropagation()} @click=${() => this.emitOp({ type: "removeNode", nodeId: this.nodeId })}>✕</button>
            </span>`
            : nothing
        }
      </div>
      <div class="body">${this.renderBody()}</div>
      ${
        draggable
          ? html`<div class="handle se" @pointerdown=${(e: PointerEvent) => this.startDrag(e, "resize")}></div>`
          : nothing
      }
      ${this.filtersOpen ? this.renderFilters() : nothing}
      ${this.configOpen ? this.renderConfig() : nothing}
    `;
  }

  /**
   * This widget's own filter controls. Available in preview as well as edit mode:
   * scoping a widget is something a VIEWER does, not an authoring act — it
   * re-fetches this widget's data and writes nothing, so it never touches the
   * dashboard's history.
   */
  private renderFilters() {
    const fields = filterFields(this.filters);
    return html`
      <div class="popover filters" @pointerdown=${(e: Event) => e.stopPropagation()} @click=${(e: Event) => e.stopPropagation()}>
        <div class="pop-title">${t("Filter this widget")}</div>
        ${repeat(
          fields,
          (f) => `${this.filterGeneration}:${f.name}`,
          (f) => renderField(f)
        )}
        <div class="pop-actions">
          <button class="ghost" @click=${this.clearFilters}>${t("Clear")}</button>
          <button @click=${this.applyFilters}>${t("Apply")}</button>
        </div>
      </div>
    `;
  }

  private applyFilters = (e: Event): void => {
    const root = (e.target as HTMLElement).closest(".popover");
    if (!root) return;
    const params = filterParams(this.filters, collectFieldValues(root, filterFields(this.filters)));
    this.emitFilters(params);
  };

  private clearFilters = (): void => {
    this.filterGeneration += 1;
    this.emitFilters({});
  };

  private emitFilters(params: Record<string, FilterValue>): void {
    this.filtersActive = Object.entries(params).filter(
      ([name, value]) =>
        JSON.stringify(value) !== JSON.stringify(this.filters.find((f) => f.name === name)?.value)
    ).length;
    this.filtersOpen = false;
    this.dispatchEvent(
      new CustomEvent("widget-filter-change", {
        detail: { componentId: this.nodeId, opaqueHandle: this.handle ?? "", params },
        bubbles: true,
        composed: true,
      })
    );
  }

  private renderBody() {
    const kind = this.widget.kind;
    const label = this.label;
    // genUI's own kinds: no loom-ui element, no data.
    if (kind === "GenuiForm") return this.renderFormComponent();
    if (kind === "GenuiControls") return this.renderControlsComponent();
    const tag = this.tag;
    if (tag === undefined) return html`<div class="error">${t("unknown widget type")}</div>`;
    // §41: the states nobody looks at while the happy path works are exactly the ones that stay
    // in English, and the ones a screen reader has nothing to say about. Localized, announced
    // politely.
    const st = this.status;
    if (st?.state === "error") {
      return html`<div class="error" role="alert">
        <span aria-hidden="true">⚠</span> ${t("{title} could not be loaded", { title: label })}
        <span class="detail">${hydrationErrorFor({ errorCode: st.finding?.code, error: st.finding?.message }, t)}</span>
      </div>`;
    }
    // No upstream rows (Decision 18, gap G5): a result, never an error, never repaired.
    if (st?.state === "empty") {
      return html`<div class="empty" role="status" aria-label=${`${label}: ${t("No data")}`}>${t("No data")}</div>`;
    }
    // A repair is queued for this handle and there is nothing to show meanwhile.
    if (st?.state === "stale" && this.value === undefined) {
      return html`<div class="skeleton" role="status" aria-live="polite" aria-label=${t("{title} is waiting for a repair", { title: label })}></div>`;
    }
    // A static widget (a Note, a user component carrying its own data) has no binding and never loads.
    const bound = this.widget.binding !== undefined;
    if (bound && this.value === undefined) {
      return html`<div class="skeleton" role="status" aria-live="polite" aria-label=${t("Loading {title}", { title: label })}></div>`;
    }
    const props = this.widget.props;
    // Display projections happen HERE, before delegation: the lu-* element sees the projected value.
    let value = projectValue(this.value, props);
    // A static embedded component draws its inline data (`props.data`); the lu-* element reads its
    // data from `value`, which an unbound widget does not have.
    if (!bound && (kind === "A2UIView" || kind === "SandboxView")) value = props.data ?? {};
    // The frame already prints the title; an lu-note would print it again.
    // TODO(loom-ui gap G13): a title-less Note copy — lu-note should accept "no title" itself.
    const widget = kind === "Note" ? { ...this.widget, title: undefined } : this.widget;
    const el = unsafeStatic(tag);
    return staticHtml`<${el} .widget=${widget} .value=${value} .status=${st} .onAction=${this.onAction}></${el}>`;
  }

  private renderFormComponent() {
    const cfg = this.widget.props as unknown as FormComponentConfig;
    return html`
      <div class="form-widget">
        ${cfg.form.fields.map((f) => renderField(f, this.formErrors[f.name]))}
        <button class="form-submit" @click=${(e: Event) => this.submitFormComponent(e, cfg)}>
          ${cfg.submit.label ?? t("Submit")}
        </button>
      </div>
    `;
  }

  private submitFormComponent(e: Event, cfg: FormComponentConfig): void {
    const root = (e.target as HTMLElement).closest(".form-widget");
    if (!root) return;
    const values = collectFieldValues(root, cfg.form.fields);
    const errors = fieldErrorMap(cfg.form.fields, values);
    if (Object.keys(errors).length > 0) {
      this.formErrors = errors;
      return;
    }
    this.formErrors = {};
    this.dispatchEvent(
      new CustomEvent("form-submit", {
        detail: { promptTemplate: cfg.submit.promptTemplate, values },
        bubbles: true,
        composed: true,
      })
    );
  }

  // ── Control panel: a filter/parameter form that re-hydrates the dashboard in
  // place. Each field's name is the tool PARAM it sets; submitting dispatches the
  // collected values as an override map (studio + embed call hydration.setParams).
  private renderControlsComponent() {
    const cfg = this.widget.props as unknown as ControlsComponentConfig;
    return html`
      <div class="controls-widget">
        <div class="controls-fields">
          ${cfg.controls.fields.map((f) => renderField(f, this.controlErrors[f.name]))}
        </div>
        <button class="form-submit" @click=${(e: Event) => this.submitControlsComponent(e, cfg)}>
          ${cfg.submitLabel ?? cfg.controls.submitLabel ?? t("Apply")}
        </button>
      </div>
    `;
  }

  private submitControlsComponent(e: Event, cfg: ControlsComponentConfig): void {
    const root = (e.target as HTMLElement).closest(".controls-widget");
    if (!root) return;
    const values = collectFieldValues(root, cfg.controls.fields);
    const errors = fieldErrorMap(cfg.controls.fields, values);
    if (Object.keys(errors).length > 0) {
      this.controlErrors = errors;
      return;
    }
    this.controlErrors = {};
    // Coerce to the param-override wire shape (string | string[]); a checkbox maps
    // to its string form so it can bind to a boolean-ish tool param.
    const params: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(values)) {
      params[k] = Array.isArray(v) ? v : String(v);
    }
    this.dispatchEvent(
      new CustomEvent("controls-change", {
        detail: { params },
        bubbles: true,
        composed: true,
      })
    );
  }

  private renderConfig() {
    return html`
      <div class="popover" @pointerdown=${(e: Event) => e.stopPropagation()}>
        ${
          this.binding
            ? html`<div class="tabs">
              <button class=${this.configTab === "widget" ? "on" : ""} @click=${() => (this.configTab = "widget")}>${t("Widget")}</button>
              <button class=${this.configTab === "data" ? "on" : ""} @click=${() => this.openDataTab()}>${t("Data source")}</button>
            </div>`
            : nothing
        }
        ${this.binding && this.configTab === "data" ? this.renderDataTab() : this.renderWidgetTab()}
      </div>
    `;
  }

  private openDataTab(): void {
    this.configTab = "data";
    if (this.binding && this.remapTool === "") {
      this.remapTool = this.binding.tool;
      this.remapParams = JSON.stringify(this.binding.params, null, 2);
    }
  }

  private renderDataTab() {
    const b = this.binding!;
    return html`
      <label>${t("Backing tool (repoint — no code)")}</label>
      <select .value=${this.remapTool} @change=${(e: Event) => (this.remapTool = (e.target as HTMLSelectElement).value)}>
        ${this.catalog.map((tool) => html`<option value=${tool.name} ?selected=${tool.name === this.remapTool}>${tool.name}</option>`)}
      </select>
      <label>${t("Parameters (JSON; use $now-7d style tokens)")}</label>
      <textarea
        class="params"
        .value=${this.remapParams}
        @input=${(e: Event) => (this.remapParams = (e.target as HTMLTextAreaElement).value)}
      ></textarea>
      <div style="font-size:10px;color:var(--gx-text-dim);margin:4px 0">
        ${t("Requires shape")} <b>${b.requiredShape}</b>.
        ${t("The agent writes & validates the reshape automatically.")}
      </div>
      <button
        style="width:100%;background:var(--gx-accent);color:#fff;border:none;border-radius:6px;padding:6px;cursor:pointer;font:inherit;font-weight:600"
        ?disabled=${this.remapping}
        @click=${() => this.doRemap()}
      >
        ${this.remapping ? t("Remapping…") : t("Remap data source")}
      </button>
    `;
  }

  private doRemap(): void {
    let params: Record<string, unknown>;
    try {
      params = this.remapParams.trim().length > 0 ? JSON.parse(this.remapParams) : {};
    } catch {
      this.dispatchEvent(
        new CustomEvent("remap-error", {
          detail: t("Parameters must be valid JSON"),
          bubbles: true,
          composed: true,
        })
      );
      return;
    }
    this.remapping = true;
    this.dispatchEvent(
      new CustomEvent("remap", {
        detail: {
          componentId: this.nodeId,
          tool: this.remapTool,
          params,
          done: () => {
            this.remapping = false;
            this.configOpen = false;
          },
        },
        bubbles: true,
        composed: true,
      })
    );
  }

  private renderWidgetTab() {
    const handle = this.handle;
    return html`
        <label>${t("Title")}</label>
        <input
          .value=${this.widget.title ?? ""}
          @change=${(e: Event) => {
            // A retitle is the user's own text: keyed by itself, the SAME rule the server applies
            // to a legacy retitle (Decision 10, pre-flight P10).
            const text = (e.target as HTMLInputElement).value;
            this.emitOp({
              type: "setLabel",
              nodeId: this.nodeId,
              label: { key: text, fallback: text },
            });
          }}
        />
        <label>${t("Hydration priority")}</label>
        <select
          .value=${this.priority}
          @change=${(e: Event) => {
            if (handle === undefined) return;
            this.emitOp({
              type: "bindProvider",
              nodeId: this.nodeId,
              handle,
              priority: (e.target as HTMLSelectElement).value as HydrationPriority,
            });
          }}
        >
          <option value="P0" ?selected=${this.priority === "P0"}>${t("P0 — immediate")}</option>
          <option value="P1" ?selected=${this.priority === "P1"}>${t("P1 — batched")}</option>
          <option value="P2" ?selected=${this.priority === "P2"}>${t("P2 — lazy (on scroll)")}</option>
        </select>
        ${
          this.binding
            ? html`<button
              style="width:100%; margin-top:10px; background:rgba(52,211,153,.12); border:1px solid rgba(52,211,153,.4); color:#34d399; border-radius:6px; padding:6px; cursor:pointer; font:inherit; font-weight:600; font-size:12px"
              @click=${() => {
                this.configOpen = false;
                this.dispatchEvent(
                  new CustomEvent("ab-test-widget", {
                    detail: this.nodeId,
                    bubbles: true,
                    composed: true,
                  })
                );
              }}
            >
              🧪 ${t("A/B test this widget")}
            </button>`
            : nothing
        }
        <label style="margin-top:8px">
          <button
            style="width:100%; background:var(--gx-panel); border:1px solid var(--gx-border); color:var(--gx-text); border-radius:6px; padding:5px; cursor:pointer"
            @click=${() => (this.configOpen = false)}
          >
            ${t("Done")}
          </button>
        </label>
    `;
  }

  // ── Drag / resize (pointer events + grid snapping) ────────────────────────

  private startDrag(e: PointerEvent, kind: DragKind): void {
    const host = this.parentElement;
    const grid = host?.parentElement ?? null;
    const orig = placementOf(host);
    // Only a cell placed on a grid is draggable; a flow container's child has no coordinates.
    if (!this.editMode || e.button !== 0 || orig === undefined || grid === null) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY };
    const { colWidth, rowHeight, gap, columns } = measureGrid(grid);
    // A mirrored grid counts columns from the right: dragging toward the right is toward column 1.
    const dir = getComputedStyle(grid).direction === "rtl" ? -1 : 1;
    let last: GridPosition = { ...orig };
    this.setAttribute("data-dragging", "");

    const onMove = (ev: PointerEvent) => {
      const dx = Math.round(((ev.clientX - start.x) * dir) / (colWidth + gap));
      const dy = Math.round((ev.clientY - start.y) / (rowHeight + gap));
      const next: GridPosition =
        kind === "move"
          ? {
              ...orig,
              x: clamp(orig.x + dx, 0, columns - orig.w),
              y: Math.max(orig.y + dy, 0),
            }
          : {
              ...orig,
              w: clamp(orig.w + dx, 2, columns - orig.x),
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
      this.removeAttribute("data-dragging");
      this.dispatchEvent(
        new CustomEvent("drag-preview", { detail: null, bubbles: true, composed: true })
      );
      if (last.x !== orig.x || last.y !== orig.y || last.w !== orig.w || last.h !== orig.h) {
        this.emitOp(
          kind === "move"
            ? { type: "setPlacement", nodeId: this.nodeId, column: last.x + 1, row: last.y + 1 }
            : {
                type: "setPlacement",
                nodeId: this.nodeId,
                column: last.x + 1,
                span: last.w,
                row: last.y + 1,
                rowSpan: last.h,
              }
        );
      }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }

  private emitOp(op: Operation): void {
    this.dispatchEvent(new CustomEvent("layout-op", { detail: op, bubbles: true, composed: true }));
  }

  /** Clicking the title bar references the widget in the chat composer. */
  private onBarClick(e: MouseEvent): void {
    if ((e.target as HTMLElement).closest("button")) return; // ignore action controls
    this.dispatchEvent(
      new CustomEvent("select-widget", { detail: this.nodeId, bubbles: true, composed: true })
    );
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
