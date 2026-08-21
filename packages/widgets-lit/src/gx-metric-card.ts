import { type CanonicalDataShape, effectiveFormat } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { describeShape } from "./a11y.js";
import { measure } from "./format.js";

@customElement("gx-metric-card")
export class GxMetricCard extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;
  /** The widget's title, for the accessible description (PRD §41). */
  @property() label = "";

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
      margin-inline-start: 6px;
    }
    .label {
      font-size: 12px;
      color: var(--gx-text-dim, #8b949e);
      margin-top: 2px;
    }
    .delta {
      display: inline-block;
      margin-inline-start: 10px;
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
    const fmt = effectiveFormat(d.format, d.unit);
    // A currency/percent/unit format already renders its own symbol, so the
    // legacy `unit` suffix would double it up ("$1,234.50 $").
    const suffix = fmt === undefined ? d.unit : undefined;
    return html`
      <div role="group" aria-label=${describeShape(d, this.label)}>
        <div aria-hidden="true">
          <span class="value">${measure(d.value, fmt)}</span>
          ${suffix ? html`<span class="unit">${suffix}</span>` : nothing}
          ${
            delta !== null
              ? html`<span class="delta ${delta >= 0 ? "up" : "down"}"
                >${delta >= 0 ? "▲" : "▼"} ${measure(Math.abs(delta), {
                  semanticType: "percentage",
                  maximumFractionDigits: 1,
                })}</span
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
