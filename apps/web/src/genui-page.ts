import {
  currentLocale,
  initLocale,
  onLocaleChange,
  setLocaleBaseUrl,
  t,
} from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type {
  FilterValue,
  HydrateRequest,
  HydrationResponse,
  PublicLayoutSchema,
  StyleTokens,
} from "@genui/shared";
import { STYLE_TOKEN_VARS } from "@genui/shared";
import { HydrationController } from "@genui/ui-sdk";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import "@genui/widgets-lit"; // register the gx-* widget elements (standalone use)
import "./studio/canvas-grid.js";

// Distributable public-page web component. An external web app drops the bundle and
// an element:
//
//   <script src="https://genui.host/genui-page.js"></script>
//   <genui-page token="<publish token>" base-url="https://genui.host"></genui-page>
//
// It renders the PUBLISHED blueprint (read-only, login-free, publisher-scoped
// hydration) via the same headless HydrationController + <canvas-grid> the studio
// uses. Self-contained: brings its own --gx-* design tokens so it renders correctly
// in any host page without extra CSS.
@customElement("genui-page")
export class GenuiPage extends LitElement {
  /** The public link token minted by POST /api/dashboards/:id/publish. */
  @property() token = "";
  /** API origin (e.g. https://genui.host). Empty = same origin as the host page. */
  @property({ attribute: "base-url" }) baseUrl = "";
  /** Per-viewer token (NFR3): the embedding app mints it for the end-user and sets
   * it here; sent as X-Viewer-Token so the page hydrates under the viewer's scope.
   * Required only when the owning application enabled per-viewer auth. */
  @property({ attribute: "viewer-token" }) viewerToken = "";

  @state() private layout: PublicLayoutSchema | null = null;
  @state() private hydration: HydrationController | null = null;
  @state() private error: string | null = null;

  constructor() {
    super();
    localized(this);
    // Chrome re-renders from the catalogue in the browser, but the dashboard's own
    // words are translated server-side — so a locale change has to re-fetch the
    // page, not just repaint it.
    onLocaleChange(() => {
      void this.load();
    });
  }

  updated(changed: Map<string, unknown>): void {
    if (changed.has("token") || changed.has("baseUrl") || changed.has("viewerToken")) {
      // This element is distributed to third-party origins, so its catalogue has to
      // come from the genUI host rather than from whatever page is embedding it.
      setLocaleBaseUrl(this.baseUrl);
      // Resolve the locale BEFORE loading: the page request carries it, so awaiting
      // here is what stops the first paint being English and then swapping.
      void initLocale().then(() => this.load());
    }
  }

  private async load(): Promise<void> {
    if (this.token === "") return;
    const base = this.baseUrl;
    const token = this.token;
    this.error = null;
    this.layout = null;
    this.hydration = null;
    try {
      const viewerToken = this.viewerToken;
      const res = await fetch(`${base}/api/public/pages/${token}`, {
        headers: { "accept-language": currentLocale() },
      });
      if (!res.ok) throw new Error(t("page not found"));
      const page = (await res.json()) as {
        layout: PublicLayoutSchema;
        style?: StyleTokens;
        requiresViewerToken?: boolean;
      };
      // The page needs a per-viewer token but none was supplied — fail clearly
      // rather than firing hydrate requests that will all 401.
      if (page.requiresViewerToken && viewerToken === "") {
        throw new Error(t("this page requires a viewer token (set the viewer-token attribute)"));
      }
      // Apply the application's brand tokens as inline --gx-* custom properties on the
      // host (overrides the defaults; setProperty is injection-safe).
      if (page.style) {
        for (const [key, cssVar] of Object.entries(STYLE_TOKEN_VARS)) {
          const value = page.style[key as keyof StyleTokens];
          if (value) this.style.setProperty(cssVar, value);
        }
      }
      // The server derives dashboard/checkpoint/identity from the token, so the
      // public hydrate transport forwards only the requested handles + time range +
      // control-panel filters, plus the viewer token (X-Viewer-Token) when set.
      const transport = (req: HydrateRequest): Promise<HydrationResponse> =>
        fetch(`${base}/api/public/pages/${token}/hydrate`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            // Measure names in the hydrated payload are translated server-side too.
            "accept-language": currentLocale(),
            ...(viewerToken !== "" && { "x-viewer-token": viewerToken }),
          },
          body: JSON.stringify({
            requests: req.requests,
            ...(req.timeRange !== undefined && { timeRange: req.timeRange }),
            ...(req.params !== undefined && { params: req.params }),
          }),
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
      /* Self-contained design tokens so the widgets render in any host page. */
      --gx-bg: #0e1116;
      --gx-panel: #161b22;
      --gx-panel-2: #1c2128;
      --gx-border: #30363d;
      --gx-text: #e6edf3;
      --gx-text-dim: #8b949e;
      --gx-accent: #6366f1;
      --gx-accent-soft: rgba(99, 102, 241, 0.15);
      --gx-grid: rgba(139, 148, 158, 0.12);
      --gx-radius: 10px;
      /* loom-ui's tokens follow genUI's (declared here so a brand override of --gx-* flows through). */
      --lu-text: var(--gx-text);
      --lu-text-dim: var(--gx-text-dim);
      --lu-border: var(--gx-border);
      --lu-panel: var(--gx-panel);
      --lu-panel-2: var(--gx-panel-2);
      --lu-grid: var(--gx-grid);
      --lu-accent: var(--gx-accent);
      --lu-radius: var(--gx-radius);
      color: var(--gx-text);
    }
    .msg {
      padding: 24px;
      color: var(--gx-text-dim);
    }
  `;

  render() {
    if (this.error !== null) return html`<div class="msg">${this.error}</div>`;
    if (this.layout === null || this.hydration === null)
      return html`<div class="msg">${t("Loading…")}</div>`;
    return html`<canvas-grid
      .layout=${this.layout}
      .hydration=${this.hydration}
      .editMode=${false}
      @controls-change=${(e: CustomEvent<{ params: Record<string, FilterValue> }>) =>
        this.hydration?.setParams(e.detail.params)}
    ></canvas-grid>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "genui-page": GenuiPage;
  }
}
