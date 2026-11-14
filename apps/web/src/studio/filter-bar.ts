import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { FilterSpec, TimeRange } from "@genui/shared";
import { filterFields, filterParams, paramFilters, timeRangeFilter } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import "@loomwork/ui-renderer-lit/elements/lu-time-range-picker"; // defines <lu-time-range-picker>
import { collectFieldValues, formFieldStyles, renderField } from "./form-fields.js";

// The dashboard's page-level filter bar: the rendered half of the filter
// catalogue captured at generation time (`layout.filters.dashboard`).
//
// It renders what the DATA SOURCES accept, not what a model guessed they accept
// — every control here came from a tool's input schema, so a viewer can only
// ever ask for something the backend will honour. Each spec becomes the same
// FormField the wizard and the form widget use, so a select here looks and
// behaves exactly like a select anywhere else in the product.
//
// Emits `controls-change` with the collected `params` — the identical event and
// payload the LLM-authored `controls` widget emits, so every surface that already
// wires that event (studio, the public embed) gets this bar for free.
@customElement("filter-bar")
export class FilterBar extends LitElement {
  /** Dashboard-scope specs, straight off the layout. */
  @property({ attribute: false }) specs: FilterSpec[] = [];
  /** Current window, for the time-range control (when this bar owns it). */
  @property({ attribute: false }) timeRange?: TimeRange;
  /**
   * Render the window control here. False when the surface already has its own
   * picker (the studio's top bar), so the dashboard never grows two of them.
   */
  @property({ type: Boolean }) showTimeRange = false;
  /**
   * Bumped to reset every control to its captured default. The fields are keyed
   * on it, so lit discards and rebuilds them — the honest way to clear a form
   * whose values live in the DOM.
   */
  @state() private generation = 0;
  /** Filters currently overriding a widget's baked value (for the count badge). */
  @state() private active = 0;

  constructor() {
    super();
    localized(this);
  }

  static styles = [
    formFieldStyles,
    css`
    :host {
      display: block;
    }
    .bar {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: 10px 14px;
      padding: 10px 12px;
      margin-bottom: 14px;
      background: var(--gx-panel);
      border: 1px solid var(--gx-border);
      border-radius: var(--gx-radius);
    }
    /* Compact the shared field styles into a single row of controls. */
    .bar .ff {
      margin-bottom: 0;
      gap: 4px;
      min-width: 130px;
    }
    .bar .ff input,
    .bar .ff select,
    .bar .ff textarea {
      padding: 5px 8px;
      border-radius: 7px;
      font-size: 12px;
    }
    .bar .ff select[multiple] {
      min-height: 64px;
    }
    /* A boolean dimension is a checkbox beside its label, not a stretched row. */
    .bar .ff-check {
      min-width: 0;
      align-self: center;
    }
    .bar .ff-label {
      font-size: 10px;
      letter-spacing: 0.04em;
      text-transform: uppercase;
    }
    .lead {
      display: flex;
      align-items: center;
      gap: 6px;
      align-self: center;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--gx-text-dim);
    }
    .count {
      color: var(--gx-accent);
      background: var(--gx-accent-soft);
      border-radius: 999px;
      padding: 1px 7px;
      font-size: 10px;
    }
    .spacer {
      flex: 1;
    }
    .clear {
      align-self: center;
      background: none;
      border: 1px solid var(--gx-border);
      color: var(--gx-text-dim);
      border-radius: 8px;
      padding: 5px 11px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }
    .clear:hover {
      color: var(--gx-text);
      border-color: var(--gx-accent);
    }
    lu-time-range-picker {
      align-self: center;
    }
  `,
  ];

  render() {
    const params = paramFilters(this.specs);
    const window = this.showTimeRange ? timeRangeFilter(this.specs) : undefined;
    if (params.length === 0 && window === undefined) return nothing;
    const fields = filterFields(this.specs);
    return html`
      <div class="bar" @change=${this.onChange}>
        <span class="lead">
          ${t("Filters")} ${this.active > 0 ? html`<span class="count">${this.active}</span>` : nothing}
        </span>
        ${
          window !== undefined
            ? html`<lu-time-range-picker .value=${this.timeRange}></lu-time-range-picker>`
            : nothing
        }
        ${repeat(
          fields,
          (f) => `${this.generation}:${f.name}`,
          (f) => renderField(f)
        )}
        <span class="spacer"></span>
        ${
          this.active > 0
            ? html`<button class="clear" @click=${this.clear}>${t("Clear")}</button>`
            : nothing
        }
      </div>
    `;
  }

  /** A control settled (select picked, text committed) → collect the whole bar and
   * publish it. One event per interaction: hydration re-requests every widget the
   * params reach, so emitting per keystroke would refetch the page mid-word. */
  private onChange = (e: Event): void => {
    // The time picker fires its own `lu-time-range`; its internal inputs must
    // not be read as filter fields.
    if ((e.target as HTMLElement).closest("lu-time-range-picker")) return;
    const root = this.shadowRoot?.querySelector(".bar");
    if (!root) return;
    const params = filterParams(this.specs, collectFieldValues(root, filterFields(this.specs)));
    this.active = countOverrides(this.specs, params);
    this.emit(params);
  };

  private clear = (): void => {
    this.generation += 1;
    this.active = 0;
    this.emit({});
  };

  private emit(params: Record<string, unknown>): void {
    this.dispatchEvent(
      new CustomEvent("controls-change", { detail: { params }, bubbles: true, composed: true })
    );
  }
}

/** How many filters currently differ from what generation baked — the number a
 * viewer thinks of as "filters applied". A control sitting at its captured value
 * changes nothing, so it doesn't count. */
function countOverrides(specs: readonly FilterSpec[], params: Record<string, unknown>): number {
  let n = 0;
  for (const spec of paramFilters(specs)) {
    const value = params[spec.name];
    if (value === undefined) continue;
    if (JSON.stringify(value) !== JSON.stringify(spec.value)) n += 1;
  }
  return n;
}

declare global {
  interface HTMLElementTagNameMap {
    "filter-bar": FilterBar;
  }
}
