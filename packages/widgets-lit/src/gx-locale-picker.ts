import { localeLabel } from "@genui/i18n";
import { i18n, loadManifest, setLocale, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";

/**
 * Language picker. Shared by the studio and the authoring shell, so both read the
 * same list from the same place.
 *
 * The options come from the server's `/locales` listing rather than a constant here:
 * the translation team adds a language by shipping a file, and it appears. Renders
 * nothing at all while only English exists, so the header stays clean until there is
 * genuinely a choice to make.
 */
@customElement("gx-locale-picker")
export class GxLocalePicker extends LitElement {
  @state() private locales: string[] = [];

  static styles = css`
    select {
      background: var(--gx-panel-2);
      color: var(--gx-text);
      border: 1px solid var(--gx-border);
      border-radius: 8px;
      padding: 6px 10px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }
  `;

  constructor() {
    super();
    localized(this);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void loadManifest().then((m) => {
      this.locales = m.locales;
    });
  }

  render() {
    if (this.locales.length < 2) return nothing;
    const active = i18n.locale;
    return html`
      <select
        aria-label=${t("Language")}
        @change=${(e: Event) => void setLocale((e.target as HTMLSelectElement).value)}
      >
        ${this.locales.map(
          (tag) =>
            // Each option is labelled in its own language — someone who needs the
            // German option cannot necessarily read the word "German".
            html`<option value=${tag} ?selected=${tag === active}>${localeLabel(tag)}</option>`
        )}
      </select>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "gx-locale-picker": GxLocalePicker;
  }
}
