import type { CanonicalDataShape } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { formatValue } from "./charts/svg.js";

@customElement("gx-metric-card")
export class GxMetricCard extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;

  static styles = css`
    :host {
      display: flex;
      height: 100%;
      align-items: center;
      padding: 4px 10px;
      box-sizing: border-box;
    }
    .value {
      font-size: clamp(22px, 4.2cqw, 40px);
      font-weight: 650;
      color: var(--gx-text, #e6edf3);
      letter-spacing: -0.02em;
      line-height: 1.1;
    }
    .unit {
      font-size: 13px;
      color: var(--gx-text-dim, #8b949e);
      margin-left: 6px;
    }
    .label {
      font-size: 12px;
      color: var(--gx-text-dim, #8b949e);
      margin-top: 2px;
    }
    .delta {
      display: inline-block;
      margin-left: 10px;
      font-size: 12px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
    }
    .up {
      color: #4ade80;
      background: rgba(74, 222, 128, 0.12);
    }
    .down {
      color: #f87171;
      background: rgba(248, 113, 113, 0.12);
    }
  `;

  render() {
    if (this.data?.type !== "metric") return nothing;
    const d = this.data;
    const delta = d.deltaPct ?? null;
    return html`
      <div>
        <div>
          <span class="value">${formatValue(d.value)}</span>
          ${d.unit ? html`<span class="unit">${d.unit}</span>` : nothing}
          ${
            delta !== null
              ? html`<span class="delta ${delta >= 0 ? "up" : "down"}"
                >${delta >= 0 ? "▲" : "▼"} ${Math.abs(delta).toFixed(1)}%</span
              >`
              : nothing
          }
        </div>
        ${d.label ? html`<div class="label">${d.label}</div>` : nothing}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-metric-card": GxMetricCard;
  }
}
