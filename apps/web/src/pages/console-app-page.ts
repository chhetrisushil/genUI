import { t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type { Application, DashboardSummary, StyleTokens } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, showToast } from "../state.js";

// One application: attach authored dashboards as pages, publish them (→ a public
// /p/:token URL to link/iframe), and arrange the navigation an external app renders
// from GET /api/public/apps/:slug/nav. MVP-thin — reuses the existing studio for
// authoring (a page is just a dashboard tagged with this application).
@customElement("console-app-page")
export class ConsoleAppPage extends LitElement {
  @property() applicationId = "";
  @state() private app: Application | null = null;
  @state() private pages: DashboardSummary[] = [];
  @state() private candidates: DashboardSummary[] = []; // owned dashboards not yet pages
  @state() private navLabels: Record<string, string> = {};
  @state() private publicUrls: Record<string, string> = {};
  @state() private attachId = "";
  @state() private styleTokens: StyleTokens = {};
  @state() private guide = "";
  @state() private viewerAuthRequired = false;
  @state() private viewerSecret = "";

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
      const [app, pages, all] = await Promise.all([
        client.getApplication(this.applicationId),
        client.listPages(this.applicationId),
        client.listDashboards(),
      ]);
      this.app = app;
      this.pages = pages.pages;
      const pageIds = new Set(this.pages.map((p) => p.id));
      this.candidates = all.dashboards.filter((d) => !pageIds.has(d.id));
      // Seed nav labels from the saved nav, defaulting to each page's title.
      const saved = new Map(app.nav.map((n) => [n.dashboardId, n.label]));
      this.navLabels = Object.fromEntries(
        this.pages.map((p) => [p.id, saved.get(p.id) ?? p.title])
      );
      this.styleTokens = { ...(app.style.tokens ?? {}) };
      this.guide = app.style.guide ?? "";
      this.viewerAuthRequired = app.viewerAuthRequired;
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  private async attach(): Promise<void> {
    if (this.attachId === "") return;
    try {
      await client.setPageApplication(this.attachId, this.applicationId);
      this.attachId = "";
      await this.load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  private async publishPage(id: string): Promise<void> {
    try {
      const res = await client.publish(id);
      if (res.publicUrl) this.publicUrls = { ...this.publicUrls, [id]: res.publicUrl };
      showToast(t("Published — public link ready"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  private async saveNav(): Promise<void> {
    const nav = this.pages
      .map((p) => ({ dashboardId: p.id, label: (this.navLabels[p.id] ?? "").trim() }))
      .filter((n) => n.label !== "");
    try {
      await client.setNav(this.applicationId, nav);
      showToast(t("Navigation saved"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  private async saveStyle(): Promise<void> {
    try {
      await client.setApplicationStyle(this.applicationId, {
        tokens: this.styleTokens,
        guide: this.guide,
      });
      showToast(t("Style saved — applied to published pages"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  private async saveViewerAuth(): Promise<void> {
    try {
      await client.setApplicationViewerAuth(this.applicationId, {
        required: this.viewerAuthRequired,
        // Only send a new secret when one was typed (it's write-only; blank leaves
        // the stored secret unchanged).
        ...(this.viewerSecret.trim() !== "" && { secret: this.viewerSecret.trim() }),
      });
      this.viewerSecret = "";
      showToast(t("Viewer access saved"));
      await this.load();
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e), true);
    }
  }

  private token(key: keyof StyleTokens, label: string) {
    return html`<label class="tok">
      <span>${label}</span>
      <input
        placeholder=${t("e.g. #6366f1")}
        .value=${this.styleTokens[key] ?? ""}
        @input=${(e: Event) => {
          this.styleTokens = { ...this.styleTokens, [key]: (e.target as HTMLInputElement).value };
        }}
      />
    </label>`;
  }

  static styles = css`
    :host { display: block; flex: 1; overflow-y: auto; padding: 28px 32px; }
    .back { color: var(--gx-accent); cursor: pointer; font-size: 12px; margin-bottom: 12px; display: inline-block; }
    h1 { font-size: 20px; margin: 0 0 2px; }
    .slug { color: var(--gx-text-dim); font-size: 12px; font-family: ui-monospace, Menlo, monospace; margin-bottom: 6px; }
    .navurl { font-size: 12px; color: var(--gx-text-dim); margin-bottom: 22px; }
    code { background: var(--gx-panel-2); padding: 2px 6px; border-radius: 5px; font-family: ui-monospace, Menlo, monospace; }
    h2 { font-size: 14px; margin: 22px 0 10px; }
    .row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; max-width: 760px; }
    select, input { background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 8px 11px; font: inherit; }
    button { background: var(--gx-accent); color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font: inherit; font-weight: 600; cursor: pointer; white-space: nowrap; }
    button.ghost { background: var(--gx-panel-2); color: var(--gx-text); border: 1px solid var(--gx-border); }
    .page { border: 1px solid var(--gx-border); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; max-width: 760px; }
    .page .t { font-weight: 600; font-size: 13px; margin-bottom: 8px; }
    .page .controls { display: flex; gap: 8px; align-items: center; }
    .page .label { flex: 1; }
    .pub { font-size: 12px; margin-top: 8px; }
    .pub a { color: var(--gx-accent); }
    .empty { color: var(--gx-text-dim); font-size: 13px; }
    .hint { color: var(--gx-text-dim); font-size: 12px; margin: 0 0 12px; }
    .tokens { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; max-width: 760px; }
    .tok { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--gx-text-dim); }
    .tok input { width: 150px; }
    textarea.guide { display: block; width: 100%; max-width: 760px; min-height: 70px; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 8px 11px; font: inherit; margin-bottom: 12px; resize: vertical; }
    .toggle { display: flex; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 12px; cursor: pointer; }
    input.secret { display: block; width: 100%; max-width: 420px; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 8px 11px; font: inherit; margin-bottom: 12px; }
  `;

  render() {
    if (this.app === null) return html`<div class="empty">${t("Loading…")}</div>`;
    const navUrl = `${location.origin}/api/public/apps/${this.app.slug}/nav`;
    return html`
      <span class="back" @click=${() => go("/console")}>${t("← Applications")}</span>
      <h1>${this.app.name}</h1>
      <div class="slug">/${this.app.slug}</div>
      <div class="navurl">${t("Public nav manifest:")} <code>${navUrl}</code></div>

      <h2>${t("Add a page")}</h2>
      <div class="row">
        <select
          .value=${this.attachId}
          @change=${(e: Event) => {
            this.attachId = (e.target as HTMLSelectElement).value;
          }}
        >
          <option value="">${t("Attach an existing dashboard…")}</option>
          ${this.candidates.map((d) => html`<option value=${d.id}>${d.title}</option>`)}
        </select>
        <button @click=${() => this.attach()}>${t("Add")}</button>
        <button class="ghost" @click=${() => go(`/?app=${this.applicationId}`)}>
          ${t("Author a new page…")}
        </button>
      </div>

      <h2>${t("Pages & navigation")}</h2>
      ${
        this.pages.length === 0
          ? html`<div class="empty">${t("No pages yet — attach a dashboard above.")}</div>`
          : html`
              ${this.pages.map(
                (p) => html`<div class="page">
                  <div class="t">${p.title}</div>
                  <div class="controls">
                    <input
                      class="label"
                      placeholder=${t("Nav label")}
                      .value=${this.navLabels[p.id] ?? ""}
                      @input=${(e: Event) => {
                        this.navLabels = {
                          ...this.navLabels,
                          [p.id]: (e.target as HTMLInputElement).value,
                        };
                      }}
                    />
                    <button @click=${() => this.publishPage(p.id)}>${t("Publish")}</button>
                    <button class="ghost" @click=${() => go(`/d/${p.id}`)}>${t("Edit")}</button>
                  </div>
                  ${
                    this.publicUrls[p.id]
                      ? html`<div class="pub">
                          ${t("Public URL:")}
                          <a href=${this.publicUrls[p.id]} target="_blank" rel="noreferrer"
                            >${location.origin}${this.publicUrls[p.id]}</a
                          >
                        </div>`
                      : ""
                  }
                </div>`
              )}
              <button @click=${() => this.saveNav()}>${t("Save navigation")}</button>
            `
      }

      <h2>${t("Brand style")}</h2>
      <p class="hint">
        ${t("Applied live to this application's published pages (iframe + web component).")}
      </p>
      <div class="tokens">
        ${this.token("accent", t("Accent"))} ${this.token("bg", t("Background"))}
        ${this.token("panel", t("Panel"))} ${this.token("text", t("Text"))}
      </div>
      <textarea
        class="guide"
        placeholder=${t("Brand / UX guidance for the composer (optional)…")}
        .value=${this.guide}
        @input=${(e: Event) => {
          this.guide = (e.target as HTMLTextAreaElement).value;
        }}
      ></textarea>
      <button @click=${() => this.saveStyle()}>${t("Save style")}</button>

      <h2>${t("Viewer access")}</h2>
      <p class="hint">
        ${t(
          "By default a published page shows every viewer the publisher's data. Enable per-viewer scoping to have your app mint a signed token (with this secret) that scopes each end-user to their own regions."
        )}
      </p>
      <label class="toggle">
        <input
          type="checkbox"
          .checked=${this.viewerAuthRequired}
          @change=${(e: Event) => {
            this.viewerAuthRequired = (e.target as HTMLInputElement).checked;
          }}
        />
        <span>
          ${
            this.viewerAuthRequired
              ? t("Require a per-viewer token")
              : t("Require a per-viewer token (off)")
          }
        </span>
      </label>
      <input
        class="secret"
        type="password"
        placeholder=${t("Signing secret (write-only — leave blank to keep current)")}
        .value=${this.viewerSecret}
        @input=${(e: Event) => {
          this.viewerSecret = (e.target as HTMLInputElement).value;
        }}
      />
      <button @click=${() => this.saveViewerAuth()}>${t("Save viewer access")}</button>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "console-app-page": ConsoleAppPage;
  }
}
