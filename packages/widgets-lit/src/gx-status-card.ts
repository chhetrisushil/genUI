import type { CanonicalDataShape } from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property } from "lit/decorators.js";
import { describeShape } from "./a11y.js";

@customElement("gx-status-card")
export class GxStatusCard extends LitElement {
  @property({ attribute: false }) data?: CanonicalDataShape;
  /** The widget's title, for the accessible description (PRD §41). */
  @property() label = "";

  static styles = css`
    /* Present to a screen reader, absent to the eye — the description is already
       visible as the headline, so showing it twice would be noise. */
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
      display: flex;
      height: 100%;
      align-items: center;
      gap: 10px;
      padding: 6px 10px;
      box-sizing: border-box;
    }
    .dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      flex: none;
      box-shadow: 0 0 8px currentColor;
    }
    .ok {
      color: #4ade80;
    }
    .warning {
      color: #fbbf24;
    }
    .critical {
      color: #f87171;
    }
    .headline {
      font-size: 14px;
      font-weight: 600;
      color: var(--gx-text, #e6edf3);
      line-height: 1.3;
    }
    .detail {
      font-size: 12px;
      color: var(--gx-text-dim, #8b949e);
      margin-top: 2px;
    }
  `;

  render() {
    if (this.data?.type !== "status") return nothing;
    const d = this.data;
    return html`
      <span
        role="status"
        aria-live="polite"
        class="sr-only"
        >${describeShape(d, this.label)}</span
      >
      <span class="dot ${d.level}" style="background: currentColor" aria-hidden="true"></span>
      <div>
        <div class="headline">${d.headline}</div>
        ${d.detail ? html`<div class="detail">${d.detail}</div>` : nothing}
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-status-card": GxStatusCard;
  }
}
