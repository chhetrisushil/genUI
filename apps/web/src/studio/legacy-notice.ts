import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";

/**
 * An ARCHIVED dashboard version (6.3 D1b): a row from before the Experience model that was never
 * converted and was waived by an operator. The server no longer converts old rows on the fly, so it
 * has no Blueprint and nothing to draw (and the studio head is read-only). The SAME localized notice
 * on every surface (studio head, history preview, shared view, experiment, public embed) — a blank
 * canvas or a "not found" would say something false about a dashboard that exists.
 */
@customElement("legacy-notice")
export class LegacyNotice extends LitElement {
  /** Set where the reader can ask the agent for a change (the studio). Elsewhere (embed, shared,
   * experiment) an anonymous reader cannot, so the copy must not tell them to. */
  @property({ type: Boolean }) agent = false;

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
    return html`<div role="status">${
      this.agent
        ? t("This dashboard version is archived and read-only.")
        : t("This dashboard is not available.")
    }</div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "legacy-notice": LegacyNotice;
  }
}
