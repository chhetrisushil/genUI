import { localeLabel } from "@genui/i18n";
import { i18n, loadManifest, setLocale, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";

/**
 * Language picker. Shared by the studio and the authoring shell, so both read the
 * same list from the same place.
 *
 * The options come from the server's `/locales` listing rather than a constant here:
 * the translation team adds a language by shipping a file, and it appears.
 *
 * Always rendered, including when only one language exists. Hiding it then looked
 * tidier but read as a missing feature — there was nothing on screen to say the app
 * HAS languages, or which one you are in. A disabled control showing "English"
 * answers both, and the header no longer changes shape when a locale file lands.
 */
@customElement("genui-locale-picker")
export class GenuiLocalePicker extends LitElement {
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
    select:disabled {
      /* Legible, not invisible: it is still telling you which language you are in. */
      opacity: 0.65;
      cursor: default;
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
    const active = i18n.locale;
    // Before the manifest arrives — and if the active locale is one the server did
    // not list, e.g. a stale `?locale=` — the active tag is still offered, so the
    // control always has a selected option and never renders blank.
    const locales = this.locales.includes(active) ? this.locales : [active, ...this.locales];
    const soleOption = locales.length < 2;
    return html`
      <select
        aria-label=${t("Language")}
        ?disabled=${soleOption}
        title=${soleOption ? t("No other languages are available yet") : t("Language")}
        @change=${(e: Event) => void setLocale((e.target as HTMLSelectElement).value)}
      >
        ${locales.map(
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
    "genui-locale-picker": GenuiLocalePicker;
  }
}
