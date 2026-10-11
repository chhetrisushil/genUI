import { KeyRegistry, type LocalizationEntry, isRtlLanguage } from "@genui/i18n";
import { formattingLocale, i18n, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import {
  type StringStatus,
  coverageOf,
  experienceLocalizationStatus,
  specFromExperience,
} from "@genui/shared";
import { LitElement, css, html, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { Experience } from "../api.js";

// ── What an author can see that a reader must not ────────────────────────────
//
// PRD §26 and §45. The reader's experience of a missing translation is fluent
// English and no indication anything is wrong — that is the whole point of a
// mandatory defaultMessage. It also means the person who could DO something
// about it has no signal either, unless they are given one deliberately.
//
// So the asymmetry is the feature:
//
//   end user      sees "Export"
//   telemetry     records localization.fallback_used
//   this panel    says "falling back — no de-DE translation"
//
// Everything here is computed in the browser from what is already loaded: the
// blueprint's own strings, the active catalogue, and the same key-minting the
// server uses. No new endpoint, and no chance of the panel and the renderer
// disagreeing about what will happen, because they consult the same catalogue.

type Row = StringStatus & { entry?: LocalizationEntry };

@customElement("localization-panel")
export class LocalizationPanel extends LitElement {
  @property({ attribute: false }) experience?: Experience;
  @state() private expanded = false;
  @state() private selected?: Row;

  constructor() {
    super();
    localized(this);
  }

  static styles = css`
    :host {
      display: block;
    }
    .summary {
      display: flex;
      gap: 12px;
      align-items: baseline;
      flex-wrap: wrap;
      margin-bottom: 8px;
    }
    .pct {
      font-size: 20px;
      font-weight: 700;
    }
    .bar {
      height: 6px;
      border-radius: 3px;
      background: var(--gx-panel-2);
      overflow: hidden;
      margin-bottom: 10px;
    }
    .bar > i {
      display: block;
      height: 100%;
      background: var(--gx-accent);
    }
    ul {
      list-style: none;
      margin: 0;
      padding: 0;
      max-height: 260px;
      overflow: auto;
    }
    li {
      padding: 6px 8px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      display: flex;
      gap: 8px;
      align-items: baseline;
    }
    li:hover {
      background: var(--gx-panel-2);
    }
    .dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      flex: none;
    }
    .translated .dot {
      background: #4ade80;
    }
    .fallback .dot {
      background: #fbbf24;
    }
    .src {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .mono {
      font-family: ui-monospace, Menlo, monospace;
      font-size: 11px;
      color: var(--gx-text-dim);
    }
    .detail {
      margin-top: 8px;
      padding: 8px;
      background: var(--gx-panel-2);
      border-radius: 8px;
      font-size: 12px;
    }
    .detail dt {
      color: var(--gx-text-dim);
      font-size: 11px;
      margin-top: 6px;
    }
    .detail dd {
      margin: 2px 0 0;
    }
    .muted {
      color: var(--gx-text-dim);
    }
  `;

  /**
   * Classify every string in the blueprint against the ACTIVE catalogue.
   *
   * Deliberately the same lookup order the server projects with — key first,
   * then the English text — so this panel cannot promise a translation the
   * renderer will not use, or vice versa.
   */
  private rows(): Row[] {
    const exp = this.experience;
    if (exp === undefined) return [];
    // The classification itself is a pure function in @genui/shared, tested
    // there: whether a string is translated is not a judgement that should go
    // unverified because the UI showing it lives in a package with no runner.
    const spec = specFromExperience("genui", exp.root, { registry: new KeyRegistry() });
    const entries = new Map(spec.entries.map((e) => [e.sourceMessage, e]));
    return experienceLocalizationStatus(exp.root, i18n.catalog).map((row) => {
      const entry = entries.get(row.source);
      return entry === undefined ? row : { ...row, entry };
    });
  }

  render() {
    const locale = i18n.locale;
    const rows = this.rows();
    if (rows.length === 0) return html`<p class="muted">${t("No text in this blueprint yet.")}</p>`;

    const { translated, percent: pct } = coverageOf(rows);
    const shown = this.expanded ? rows : rows.filter((r) => r.state === "fallback");

    return html`
      <div class="summary">
        <span class="pct">${pct}%</span>
        <span class="muted"
          >${t("{done} of {total} translated in {locale}", {
            done: translated,
            total: rows.length,
            locale,
          })}</span
        >
        ${
          isRtlLanguage(formattingLocale())
            ? html`<span class="mono">${t("right-to-left")}</span>`
            : nothing
        }
      </div>
      <div class="bar"><i style="width:${pct}%"></i></div>

      <label class="mono">
        <input
          type="checkbox"
          .checked=${this.expanded}
          @change=${() => (this.expanded = !this.expanded)}
        />
        ${t("show translated strings too")}
      </label>

      ${
        shown.length === 0
          ? html`<p class="muted">${t("Every string has a translation.")}</p>`
          : html`<ul>
            ${shown.map(
              (r) => html`<li
                class=${r.state}
                @click=${() => (this.selected = this.selected === r ? undefined : r)}
              >
                <span class="dot"></span>
                <span class="src">${r.rendered}</span>
                ${
                  r.state === "fallback"
                    ? html`<span class="mono">${t("falling back")}</span>`
                    : nothing
                }
                ${
                  r.expansion !== undefined
                    ? html`<span class="mono" title=${t("Much longer than the English — check it fits")}
                      >+${Math.round((r.expansion - 1) * 100)}%</span
                    >`
                    : nothing
                }
              </li>`
            )}
          </ul>`
      }
      ${this.renderDetail()}
    `;
  }

  /**
   * Everything a person needs in order to fix one string: the key it is filed
   * under, the English it falls back to, where it appears, and the context the
   * translation team was given for it.
   */
  private renderDetail() {
    const r = this.selected;
    if (r === undefined) return nothing;
    return html`<div class="detail">
      <dl>
        <dt>${t("Key")}</dt>
        <dd class="mono">${r.key}</dd>
        <dt>${t("Default message")}</dt>
        <dd>${r.source}</dd>
        ${r.where !== undefined ? html`<dt>${t("Where")}</dt><dd>${r.where}</dd>` : nothing}
        ${
          r.entry?.context !== undefined
            ? html`<dt>${t("Context given to translators")}</dt><dd>${r.entry.context}</dd>`
            : nothing
        }
        ${
          r.entry?.parameters !== undefined
            ? html`<dt>${t("Parameters that must be preserved")}</dt>
              <dd class="mono">${r.entry.parameters.map((p) => p.name).join(", ")}</dd>`
            : nothing
        }
        <dt>${t("Source hash")}</dt>
        <dd class="mono">${r.entry?.sourceHash ?? t("not in the spec yet")}</dd>
      </dl>
    </div>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "localization-panel": LocalizationPanel;
  }
}
