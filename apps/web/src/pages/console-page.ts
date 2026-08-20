import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { ApplicationSummary } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, showToast } from "../state.js";

/** Normalize any text into a url-safe slug (lowercase; runs of non-alphanumerics
 * → single hyphen; no leading/trailing hyphen) — matches the server's accepted
 * shape, so a human-typed "Sales Console" becomes "sales-console" rather than a
 * validation error. */
function slugify(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Developer console — the list of target applications a developer builds pages for.
// Each application groups pages (dashboards) and defines the navigation an external
// web app links to. MVP: create + list; open one to manage its pages + nav.
@customElement("console-page")
export class ConsolePage extends LitElement {
  @state() private apps: ApplicationSummary[] = [];
  @state() private name = "";
  @state() private slug = "";

  constructor() {
    super();
    localized(this);
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      this.apps = (await client.listApplications()).applications;
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  /** The slug that will be used: the typed slug normalized, or derived from the
   * name when the slug field is left blank. */
  private get effectiveSlug(): string {
    return slugify(this.slug) || slugify(this.name);
  }

  private async create(): Promise<void> {
    const name = this.name.trim();
    const slug = this.effectiveSlug;
    if (name === "") {
      showToast(t("Enter an application name"), true);
      return;
    }
    if (slug === "") {
      showToast(t("Add a letter or number so the URL has a slug"), true);
      return;
    }
    try {
      const { id } = await client.createApplication({ name, slug });
      this.name = "";
      this.slug = "";
      go(`/console/a/${id}`);
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  static styles = css`
    :host { display: block; flex: 1; overflow-y: auto; padding: 28px 32px; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .sub { color: var(--gx-text-dim); font-size: 13px; margin-bottom: 20px; }
    .create { display: flex; gap: 8px; margin-bottom: 8px; max-width: 640px; }
    input { flex: 1; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 8px 11px; font: inherit; }
    button { background: var(--gx-accent); color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font: inherit; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .app { border: 1px solid var(--gx-border); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; cursor: pointer; max-width: 640px; }
    .app:hover { border-color: var(--gx-accent); }
    .app .t { font-weight: 600; font-size: 14px; }
    .app .s { color: var(--gx-text-dim); font-size: 12px; font-family: ui-monospace, Menlo, monospace; }
    .empty { color: var(--gx-text-dim); font-size: 13px; }
    .preview { color: var(--gx-text-dim); font-size: 12px; margin: 0 0 22px 2px; }
    .preview code { background: var(--gx-panel-2); padding: 1px 6px; border-radius: 5px; font-family: ui-monospace, Menlo, monospace; color: var(--gx-text); }
  `;

  render() {
    return html`
      <h1>${t("Applications")}</h1>
      <p class="sub">${t("Group pages into a target application and link them into its navigation.")}</p>
      <div class="create">
        <input
          placeholder=${t("Name (e.g. Sales Console)")}
          .value=${this.name}
          @input=${(e: Event) => {
            this.name = (e.target as HTMLInputElement).value;
          }}
        />
        <input
          placeholder=${t("URL slug (optional)")}
          .value=${this.slug}
          @input=${(e: Event) => {
            this.slug = (e.target as HTMLInputElement).value;
          }}
        />
        <button @click=${() => this.create()}>${t("Create application")}</button>
      </div>
      ${
        this.name.trim() !== "" || this.slug.trim() !== ""
          ? html`<div class="preview">
              ${t("URL:")} <code>/${this.effectiveSlug || "…"}</code>
            </div>`
          : ""
      }
      ${
        this.apps.length === 0
          ? html`<div class="empty">${t("No applications yet — create one above.")}</div>`
          : this.apps.map(
              (a) => html`<div class="app" @click=${() => go(`/console/a/${a.id}`)}>
                <div class="t">${a.name}</div>
                <div class="s">/${a.slug}</div>
              </div>`
            )
      }
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "console-page": ConsolePage;
  }
}
