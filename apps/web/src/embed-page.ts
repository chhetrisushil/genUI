import type { HydrateRequest, HydrationResponse, PublicLayoutSchema } from "@genui/shared";
import { HydrationController } from "@genui/ui-sdk";
import { LitElement, css, html } from "lit";
import { customElement, state } from "lit/decorators.js";
import "./studio/canvas-grid.js";

// The chrome-less public page surface: renders a PUBLISHED blueprint (read-only,
// login-free) via the public token, hydrating opaque handles under the publisher's
// identity. Reuses the same headless HydrationController + <canvas-grid> the studio
// uses — no editor chrome, no session, no app globals. Also the seed of the Phase-2
// distributable <genui-page> web component.
@customElement("genui-embed-page")
export class GenuiEmbedPage extends LitElement {
  @state() private layout: PublicLayoutSchema | null = null;
  @state() private hydration: HydrationController | null = null;
  @state() private error: string | null = null;

  /** Token from /p/:token, or ?token= as a fallback. */
  private get token(): string {
    const fromPath = /\/p\/([^/?#]+)/.exec(location.pathname)?.[1];
    return fromPath ?? new URLSearchParams(location.search).get("token") ?? "";
  }

  /** Same-origin by default; ?base= lets a cross-origin host point at the API. */
  private get baseUrl(): string {
    return new URLSearchParams(location.search).get("base") ?? "";
  }

  connectedCallback(): void {
    super.connectedCallback();
    void this.load();
  }

  private async load(): Promise<void> {
    const token = this.token;
    if (token === "") {
      this.error = "no page token";
      return;
    }
    try {
      const res = await fetch(`${this.baseUrl}/api/public/pages/${token}`);
      if (!res.ok) throw new Error("page not found");
      const page = (await res.json()) as { layout: PublicLayoutSchema };
      // Public hydrate transport: the server derives dashboard/checkpoint/identity
      // from the token, so we forward only the requested handles + time range.
      const transport = (req: HydrateRequest): Promise<HydrationResponse> =>
        fetch(`${this.baseUrl}/api/public/pages/${token}/hydrate`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ requests: req.requests, timeRange: req.timeRange }),
        }).then((r) => r.json() as Promise<HydrationResponse>);
      this.hydration = new HydrationController(transport, page.layout.blueprintId);
      this.layout = page.layout;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
  }

  static styles = css`
    :host {
      display: block;
      height: 100%;
    }
    .msg {
      padding: 24px;
      color: var(--gx-text-dim, #8b949e);
    }
  `;

  render() {
    if (this.error !== null) return html`<div class="msg">${this.error}</div>`;
    if (this.layout === null || this.hydration === null)
      return html`<div class="msg">Loading…</div>`;
    return html`<canvas-grid
      .layout=${this.layout}
      .hydration=${this.hydration}
      .editMode=${false}
    ></canvas-grid>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "genui-embed-page": GenuiEmbedPage;
  }
}
