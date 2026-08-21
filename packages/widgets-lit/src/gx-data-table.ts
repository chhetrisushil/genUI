import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { type CanonicalDataShape, columnFormat, columnLabel } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { describeShape } from "./a11y.js";
import { measure } from "./format.js";

/** Cap DOM rows so a tool returning tens of thousands of rows can't build
 * hundreds of thousands of cells and jank the main thread. The full set is still
 * sorted; only the DOM is windowed, extended on demand via "show more". */
const INITIAL_ROWS = 200;
const ROW_STEP = 200;

@customElement("gx-data-table")
export class GxDataTable extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;
  /** The widget's title, for the accessible description (PRD §41). */
  @property() label = "";
  @state() private sortCol: number | null = null;
  @state() private sortDir: 1 | -1 = -1;
  @state() private visibleRows = INITIAL_ROWS;
  constructor() {
    super();
    localized(this);
  }

  // Memoize the per-column numeric detection so it isn't recomputed (O(rows×cols))
  // on every sort click — only when the underlying data reference changes.
  private numericRef?: CanonicalDataShape;
  private numericCache: boolean[] = [];

  private numericColumns(data: Extract<CanonicalDataShape, { type: "table" }>): boolean[] {
    if (this.numericRef !== data) {
      this.numericCache = data.columns.map((_, ci) =>
        data.rows.every((r) => typeof r[ci] === "number" || r[ci] === null)
      );
      this.numericRef = data;
    }
    return this.numericCache;
  }

  static styles = css`
    .sr-only {
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
      border: 0;
    }
    :host {
      display: block;
      height: 100%;
      overflow: auto;
      font-size: 12px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th,
    td {
      text-align: start;
      padding: 6px 10px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 220px;
    }
    th {
      position: sticky;
      top: 0;
      background: var(--gx-panel, #161b22);
      color: var(--gx-text-dim, #8b949e);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      cursor: pointer;
      user-select: none;
      border-bottom: 1px solid var(--gx-border, #30363d);
    }
    td {
      color: var(--gx-text, #e6edf3);
      border-bottom: 1px solid var(--gx-grid, rgba(139, 148, 158, 0.08));
    }
    td.num {
      font-variant-numeric: tabular-nums;
      text-align: end;
    }
    th.num {
      text-align: end;
    }
    tr:hover td {
      background: rgba(99, 102, 241, 0.06);
    }
    .more {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      color: var(--gx-text-dim, #8b949e);
      font-size: 11px;
    }
    .more button {
      background: rgba(99, 102, 241, 0.12);
      color: var(--gx-text, #e6edf3);
      border: 1px solid var(--gx-border, #30363d);
      border-radius: 6px;
      padding: 3px 8px;
      cursor: pointer;
      font-size: 11px;
    }
    .more button:hover {
      background: rgba(99, 102, 241, 0.22);
    }
  `;

  render() {
    if (this.data?.type !== "table") return nothing;
    const data = this.data;
    const { columns } = data;
    // Headings and per-column semantics travel together, so hiding or
    // reordering a column can never point a format at the wrong cells.
    const headings = columns.map(columnLabel);
    const formats = columns.map(columnFormat);
    const numeric = this.numericColumns(data);
    let rows = data.rows;
    if (this.sortCol !== null) {
      const c = this.sortCol;
      const dir = this.sortDir;
      rows = [...rows].sort((a, b) => {
        const av = a[c];
        const bv = b[c];
        if (av === null) return 1;
        if (bv === null) return -1;
        return (av < bv ? -1 : av > bv ? 1 : 0) * dir;
      });
    }
    const total = rows.length;
    const shown = Math.min(this.visibleRows, total);
    const windowed = shown < total ? rows.slice(0, shown) : rows;
    return html`
      <table>
        <caption class="sr-only">${describeShape(data, this.label)}</caption>
        <thead>
          <tr>
            ${headings.map(
              (c, i) => html`<th class=${numeric[i] ? "num" : ""} @click=${() => this.sortBy(i)}>
                ${c}${this.sortCol === i ? (this.sortDir === 1 ? " ↑" : " ↓") : ""}
              </th>`
            )}
          </tr>
        </thead>
        <tbody>
          ${windowed.map(
            (r) => html`<tr>
              ${r.map(
                (cell, i) =>
                  html`<td class=${numeric[i] ? "num" : ""}>
                    ${cell === null ? "—" : typeof cell === "number" ? measure(cell, formats[i]) : cell}
                  </td>`
              )}
            </tr>`
          )}
        </tbody>
      </table>
      ${
        shown < total
          ? html`<div class="more">
            ${t("Showing {shown, number} of {total, number} rows", { shown, total })}
            <button @click=${this.showMore}>
              ${t("Show {count, number} more", { count: Math.min(ROW_STEP, total - shown) })}
            </button>
          </div>`
          : nothing
      }
    `;
  }

  private showMore = (): void => {
    this.visibleRows += ROW_STEP;
  };

  private sortBy(col: number): void {
    if (this.sortCol === col) {
      this.sortDir = this.sortDir === 1 ? -1 : 1;
    } else {
      this.sortCol = col;
      this.sortDir = -1;
    }
    this.visibleRows = INITIAL_ROWS; // re-window from the top on a new sort
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-data-table": GxDataTable;
  }
}
