import { messageOf } from "@genui/i18n";
import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type {
  A2UIView,
  AuthoringBinding,
  ControlsComponentConfig,
  FilterSpec,
  FilterValue,
  FormComponentConfig,
  GridPosition,
  HydrationPriority,
  ToolCatalogEntry,
  UIComponent,
} from "@genui/shared";
import { filterFields, filterParams, hydrationErrorFor, projectCanonicalData } from "@genui/shared";
import type { HydrationState } from "@genui/ui-sdk";
import { emptyStateText, errorStateText, loadingStateText } from "@genui/widgets-lit";
import { rendererTag } from "@genui/widgets-lit";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { html as staticHtml, unsafeStatic } from "lit/static-html.js";
import { collectFieldValues, fieldErrorMap, formFieldStyles, renderField } from "./form-fields.js";

// The widget chrome: title bar, WHAT/priority tags, loading/error states, and
// (in edit mode) drag + 4-corner resize with grid snapping. Emits:
//   layout-op    {op}                — a committed move/resize/configure/remove
//   drag-preview {position | null}   — live snapped ghost rect while dragging

export interface CellMetrics {
  colWidth: number;
  rowHeight: number;
  gap: number;
}

/** A component's declarative A2UI view (config.a2uiView), if it carries a
 * well-formed one — the render path for a type with no bespoke element. */
function a2uiViewOf(config: Record<string, unknown>): A2UIView | undefined {
  const v = config.a2uiView;
  if (v !== null && typeof v === "object" && Array.isArray((v as A2UIView).nodes)) {
    return v as A2UIView;
  }
  return undefined;
}

/** A user component's sandboxed render code (config.a2uiCode), if present — runs
 * in the null-origin gx-sandbox. */
function a2uiCodeOf(config: Record<string, unknown>): string | undefined {
  return typeof config.a2uiCode === "string" && config.a2uiCode.length > 0
    ? config.a2uiCode
    : undefined;
}

type DragKind = "move" | "resize";

@customElement("widget-frame")
export class WidgetFrame extends LitElement {
  @property({ attribute: false }) component!: UIComponent;
  @property({ attribute: false }) hydration: HydrationState = { status: "idle" };
  @property({ type: Boolean }) editMode = false;
  @property({ attribute: false }) cell: CellMetrics = { colWidth: 80, rowHeight: 72, gap: 12 };
  /** Flow 2: developer data-binding for this widget (owner/editor only). */
  @property({ attribute: false }) binding?: AuthoringBinding;
  @property({ attribute: false }) catalog: ToolCatalogEntry[] = [];
  @property({ type: Number }) commentCount = 0;
  @property({ type: Boolean }) commentsMode = false;
  /** Selected as the chat's refine context. */
  @property({ type: Boolean, reflect: true }) selected = false;
  /** This widget's OWN captured filters — dimensions its tool accepts that no
   * sibling does, so the page-level bar has no control for them. */
  @property({ attribute: false }) filters: FilterSpec[] = [];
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
    this.setAttribute("aria-label", messageOf(this.component.title ?? this.component.id));
  }

  render() {
    const c = this.component;
    return html`
      <div
        class="bar ${this.editMode ? "editable" : ""}"
        title=${t("Click to reference this widget in chat")}
        @pointerdown=${this.editMode ? (e: PointerEvent) => this.startDrag(e, "move") : nothing}
        @click=${(e: MouseEvent) => this.onBarClick(e)}
      >
        ${c.role === "what" ? html`<span class="tag what">${t("PRIMARY")}</span>` : nothing}
        ${this.selected ? html`<span class="selected-tag">${t("IN CHAT")}</span>` : nothing}
        <h3 class="title">${messageOf(this.component.title ?? this.component.id)}</h3>
        ${
          this.hydration.status === "ready" && this.hydration.repaired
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
                  new CustomEvent("open-comments", { detail: c.id, bubbles: true, composed: true })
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
              <button title=${t("Remove")} @pointerdown=${(e: Event) => e.stopPropagation()} @click=${() => this.emitOp({ op: "remove", componentId: c.id })}>✕</button>
            </span>`
            : nothing
        }
      </div>
      <div class="body">${this.renderBody()}</div>
      ${
        this.editMode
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
        detail: {
          componentId: this.component.id,
          opaqueHandle: this.component.opaqueHandle ?? "",
          params,
        },
        bubbles: true,
        composed: true,
      })
    );
  }

  private renderBody() {
    const cfg = this.component.config ?? {};
    // Static widget (no opaque handle): a declarative A2UI view, an interactive
    // form (config.form), or inline text (config.text). Never hydrates.
    if (this.component.opaqueHandle === undefined) {
      // A user component's render definition (injected server-side): a declarative
      // A2UI tree or sandboxed code, bound to its static config data.
      const view = a2uiViewOf(cfg);
      if (view) return this.renderA2ui(view, cfg.a2uiData ?? {});
      const code = a2uiCodeOf(cfg);
      if (code) return this.renderSandbox(code, cfg.a2uiData ?? {});
      if (cfg.form !== undefined) return this.renderFormComponent();
      if (cfg.controls !== undefined) return this.renderControlsComponent();
      const text = typeof cfg.text === "string" ? cfg.text : "";
      return html`<div style="padding:8px 4px; white-space:pre-wrap; line-height:1.55; color:var(--gx-text);">${text}</div>`;
    }
    const h = this.hydration;
    const label = messageOf(this.component.title ?? this.component.id);
    // §41: the states nobody looks at while the happy path works are exactly the
    // ones that stay in English, and the ones a screen reader has nothing to say
    // about. Both fixed here: localized text, announced politely.
    if (h.status === "error") {
      return html`<div class="error" role="alert">
        <span aria-hidden="true">⚠</span> ${errorStateText(label)}
        <span class="detail">${hydrationErrorFor(h, t)}</span>
      </div>`;
    }
    if (h.status === "empty") {
      return html`<div class="empty" role="status" aria-label=${`${label}: ${emptyStateText()}`}>${emptyStateText()}</div>`;
    }
    if (h.status !== "ready") {
      return html`<div
        class="skeleton"
        role="status"
        aria-live="polite"
        aria-label=${loadingStateText(label)}
      ></div>`;
    }
    // Apply the widget's display config to the hydrated data before rendering
    // (e.g. a deterministic hiddenColumns projection) — no re-fetch, no renderer
    // change; the underlying data is untouched.
    const data = projectCanonicalData(h.data, cfg);
    // Dispatch via the client renderer registry (open, runtime-extensible): a
    // registered type renders through its custom element; a type with no
    // renderer but a declarative A2UI view / sandboxed code (a user component)
    // renders generically; anything else is genuinely unknown.
    const tag = rendererTag(this.component.type);
    if (tag) {
      const el = unsafeStatic(tag);
      // The title goes IN as well as on the frame: a screen reader reading
      // the chart needs to know what it is a chart of, and the visible
      // heading is a sibling it will not necessarily reach first.
      return staticHtml`<${el} .data=${data} .label=${messageOf(this.component.title ?? this.component.id)}></${el}>`;
    }
    const view = a2uiViewOf(cfg);
    if (view) return this.renderA2ui(view, data);
    const code = a2uiCodeOf(cfg);
    if (code) return this.renderSandbox(code, data);
    return html`<div class="error">${t("unknown widget type")}</div>`;
  }

  private renderA2ui(view: A2UIView, data: unknown) {
    return html`<gx-a2ui-view .view=${view} .data=${data}></gx-a2ui-view>`;
  }

  private renderSandbox(code: string, data: unknown) {
    return html`<gx-sandbox .code=${code} .data=${data}></gx-sandbox>`;
  }

  private renderFormComponent() {
    const cfg = this.component.config as unknown as FormComponentConfig;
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
    const cfg = this.component.config as unknown as ControlsComponentConfig;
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
    const c = this.component;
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
        ${this.binding && this.configTab === "data" ? this.renderDataTab() : this.renderWidgetTab(c)}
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
          componentId: this.component.id,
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

  private renderWidgetTab(c: UIComponent) {
    return html`
        <label>${t("Title")}</label>
        <input
          .value=${messageOf(c.title ?? "")}
          @change=${(e: Event) =>
            this.emitOp({
              op: "configure",
              componentId: c.id,
              config: {},
              title: (e.target as HTMLInputElement).value,
            })}
        />
        <label>${t("Hydration priority")}</label>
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
          <option value="P0" ?selected=${c.priority === "P0"}>${t("P0 — immediate")}</option>
          <option value="P1" ?selected=${c.priority === "P1"}>${t("P1 — batched")}</option>
          <option value="P2" ?selected=${c.priority === "P2"}>${t("P2 — lazy (on scroll)")}</option>
        </select>
        ${
          this.binding
            ? html`<button
              style="width:100%; margin-top:10px; background:rgba(52,211,153,.12); border:1px solid rgba(52,211,153,.4); color:#34d399; border-radius:6px; padding:6px; cursor:pointer; font:inherit; font-weight:600; font-size:12px"
              @click=${() => {
                this.configOpen = false;
                this.dispatchEvent(
                  new CustomEvent("ab-test-widget", {
                    detail: this.component.id,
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
    if (!this.editMode || e.button !== 0) return;
    e.preventDefault();
    const start = { x: e.clientX, y: e.clientY };
    const orig = { ...this.component.position };
    const { colWidth, rowHeight, gap } = this.cell;
    let last: GridPosition = { ...orig };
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

  /** Clicking the title bar references the widget in the chat composer. */
  private onBarClick(e: MouseEvent): void {
    if ((e.target as HTMLElement).closest("button")) return; // ignore action controls
    this.dispatchEvent(
      new CustomEvent("select-widget", { detail: this.component.id, bubbles: true, composed: true })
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
