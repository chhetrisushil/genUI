import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { CanonicalDataShape } from "@genui/shared";
import { formatValue } from "./charts/svg.js";

@customElement("gx-data-table")
export class GxDataTable extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;
  @state() private sortCol: number | null = null;
  @state() private sortDir: 1 | -1 = -1;

  static styles = css`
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
      text-align: left;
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
      text-align: right;
    }
    th.num {
      text-align: right;
    }
    tr:hover td {
      background: rgba(99, 102, 241, 0.06);
    }
  `;

  render() {
    if (this.data?.type !== "table") return nothing;
    const { columns } = this.data;
    let rows = [...this.data.rows];
    const numeric = columns.map((_, ci) => rows.every((r) => typeof r[ci] === "number" || r[ci] === null));
    if (this.sortCol !== null) {
      const c = this.sortCol;
      const dir = this.sortDir;
      rows = rows.sort((a, b) => {
        const av = a[c];
        const bv = b[c];
        if (av === null) return 1;
        if (bv === null) return -1;
        return (av < bv ? -1 : av > bv ? 1 : 0) * dir;
      });
    }
    return html`
      <table>
        <thead>
          <tr>
            ${columns.map(
              (c, i) => html`<th class=${numeric[i] ? "num" : ""} @click=${() => this.sortBy(i)}>
                ${c}${this.sortCol === i ? (this.sortDir === 1 ? " ↑" : " ↓") : ""}
              </th>`
            )}
          </tr>
        </thead>
        <tbody>
          ${rows.map(
            (r) => html`<tr>
              ${r.map(
                (cell, i) =>
                  html`<td class=${numeric[i] ? "num" : ""}>
                    ${cell === null ? "—" : typeof cell === "number" ? formatValue(cell) : cell}
                  </td>`
              )}
            </tr>`
          )}
        </tbody>
      </table>
    `;
  }

  private sortBy(col: number): void {
    if (this.sortCol === col) {
      this.sortDir = this.sortDir === 1 ? -1 : 1;
    } else {
      this.sortCol = col;
      this.sortDir = -1;
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-data-table": GxDataTable;
  }
}
