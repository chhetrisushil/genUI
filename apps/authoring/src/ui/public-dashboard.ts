import { currentLocale, onLocaleChange, t } from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import type { PublicPayload } from "../api.js";
import { tokenFromPath } from "../base.js";
import type { CanvasData } from "./preview-canvas.js";
import { tokens } from "./tokens.js";
import "./preview-canvas.js";

// The published dashboard: a login-free render of a blueprint's PRODUCTION
// version. Reads its token from /a/:token, fetches the public payload (the COMPILED
// Blueprint for the visitor's language, the public handle inventory and data hydrated
// under the publisher — never a provider, tool name or script), and renders it with
// the same preview-canvas the authoring editor uses.
@customElement("public-dashboard")
export class PublicDashboard extends LitElement {
  static styles = [
    tokens,
    css`
      :host { display: block; }
      header {
        display: flex; align-items: center; gap: 10px;
        padding: 14px 20px; border-bottom: 1px solid var(--gx-border); background: var(--gx-panel);
      }
      header h1 { font-size: 15px; font-weight: 600; }
      header .badge { font-size: 10px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--gx-green); color: var(--gx-green); text-transform: uppercase; letter-spacing: 0.05em; }
      header .spacer { flex: 1; }
      header .brand { font-size: 11px; color: var(--gx-text-dim); }
      main { padding: 18px 20px; max-width: 1200px; margin: 0 auto; }
      .msg { padding: 18vh 20px; text-align: center; color: var(--gx-text-dim); }
    `,
  ];

  @state() private payload?: PublicPayload;
  @state() private error = "";
  @state() private loading = true;
  constructor() {
    super();
    localized(this);
  }

  private offLocale?: () => void;

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
    // The page's generated text comes back translated from the server, so a
    // language change is a re-fetch rather than a repaint.
    this.offLocale = onLocaleChange(() => {
      void this.load();
    });
  }

  disconnectedCallback(): void {
    this.offLocale?.();
    this.offLocale = undefined;
    super.disconnectedCallback();
  }

  private get token(): string {
    return tokenFromPath(location.pathname);
  }

  private async load() {
    const token = this.token;
    if (!token) {
      this.error = "no token in the URL";
      this.loading = false;
      return;
    }
    try {
      const res = await fetch(`/api/authoring/public/${token}`, {
        headers: { "accept-language": currentLocale() },
      });
      const data = await res.json();
      if (!res.ok) throw new Error((data as { error?: string }).error ?? "failed to load");
      this.payload = data as PublicPayload;
    } catch (e) {
      this.error = (e as Error).message;
    } finally {
      this.loading = false;
    }
  }

  /** The payload's data as the canvas takes it: a handle with no value yet is "no data", not pending. */
  private canvasData(p: PublicPayload): CanvasData {
    const empty = p.inventory.handles.map((h) => h.handle).filter((h) => !(h in p.data));
    return { values: p.data, empty };
  }

  render() {
    if (this.loading) return html`<div class="msg">Loading…</div>`;
    if (this.error || !this.payload)
      return html`<div class="msg">${this.error || t("This page is not available.")}</div>`;
    return html`
      <header>
        <span class="badge">● Live</span>
        <h1>${this.payload.title}</h1>
        <span class="spacer"></span>
        <span class="brand">GenUI · published dashboard</span>
      </header>
      <main>
        <preview-canvas .blueprint=${this.payload.blueprint} .scope=${this.token} .data=${this.canvasData(this.payload)}></preview-canvas>
      </main>
    `;
  }
}
