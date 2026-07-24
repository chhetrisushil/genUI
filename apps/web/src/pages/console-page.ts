import type { ApplicationSummary } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import { go } from "../router.js";
import { client, showToast } from "../state.js";

// Developer console — the list of target applications a developer builds pages for.
// Each application groups pages (dashboards) and defines the navigation an external
// web app links to. MVP: create + list; open one to manage its pages + nav.
@customElement("console-page")
export class ConsolePage extends LitElement {
  @state() private apps: ApplicationSummary[] = [];
  @state() private name = "";
  @state() private slug = "";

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

  private async create(): Promise<void> {
    const name = this.name.trim();
    const slug = this.slug.trim().toLowerCase();
    if (name === "" || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      showToast("A name and a url-safe slug are required", true);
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
    .create { display: flex; gap: 8px; margin-bottom: 22px; max-width: 640px; }
    input { flex: 1; background: var(--gx-panel-2); border: 1px solid var(--gx-border); color: var(--gx-text); border-radius: 8px; padding: 8px 11px; font: inherit; }
    button { background: var(--gx-accent); color: #fff; border: none; border-radius: 8px; padding: 8px 14px; font: inherit; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .app { border: 1px solid var(--gx-border); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; cursor: pointer; max-width: 640px; }
    .app:hover { border-color: var(--gx-accent); }
    .app .t { font-weight: 600; font-size: 14px; }
    .app .s { color: var(--gx-text-dim); font-size: 12px; font-family: ui-monospace, Menlo, monospace; }
    .empty { color: var(--gx-text-dim); font-size: 13px; }
  `;

  render() {
    return html`
      <h1>Applications</h1>
      <p class="sub">Group pages into a target application and link them into its navigation.</p>
      <div class="create">
        <input
          placeholder="Name (e.g. Sales Console)"
          .value=${this.name}
          @input=${(e: Event) => {
            this.name = (e.target as HTMLInputElement).value;
          }}
        />
        <input
          placeholder="slug (url-safe)"
          .value=${this.slug}
          @input=${(e: Event) => {
            this.slug = (e.target as HTMLInputElement).value;
          }}
        />
        <button @click=${() => this.create()}>Create application</button>
      </div>
      ${
        this.apps.length === 0
          ? html`<div class="empty">No applications yet — create one above.</div>`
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
