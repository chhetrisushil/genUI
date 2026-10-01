import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement } from "lit/decorators.js";

/**
 * A row from before the Experience model that the server has not converted: it has no Blueprint,
 * so there is nothing to draw. The SAME localized notice on every surface (studio head, history
 * preview, shared view, experiment, public embed) — a blank canvas or a "not found" would say
 * something false about a dashboard that exists.
 */
@customElement("legacy-notice")
export class LegacyNotice extends LitElement {
  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    :host {
      flex: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
      text-align: center;
      color: var(--gx-text-dim);
    }
  `;

  render() {
    return html`<div role="status">${t("This dashboard has not been upgraded yet — ask the agent for a change to convert it.")}</div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "legacy-notice": LegacyNotice;
  }
}
