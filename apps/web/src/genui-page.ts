import { type DashboardHydration, createDashboardHydration } from "@genui/client";
import {
  currentLocale,
  initLocale,
  onLocaleChange,
  setLocaleBaseUrl,
  t,
} from "@genui/i18n/browser";
import { localized } from "@genui/i18n/lit";
import type {
  ExperienceWire,
  HydrateRequest,
  HydrationResponse,
  PublicPageResponse,
  StyleTokens,
} from "@genui/shared";
import { STYLE_TOKEN_VARS } from "@genui/shared";
import { LitElement, css, html } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import "./lib/register-elements.js"; // register the lu-* elements genUI draws (not the whole set)
import "./studio/dashboard-canvas.js";
import "./studio/legacy-notice.js";
import { bridgeLoomUiLocale } from "./lib/loom-ui-locale.js";
import { emptyFrameContext } from "./studio/frame-context.js";
import { wireOf } from "./studio/wire.js";

// Distributable public-page web component. An external web app drops the bundle and
// an element:
//
//   <script src="https://genui.host/genui-page.js"></script>
//   <genui-page token="<publish token>" base-url="https://genui.host"></genui-page>
//
// It renders the PUBLISHED blueprint (read-only, login-free, publisher-scoped
// hydration) via the same headless hydration facade + <dashboard-canvas> the studio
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

  @state() private wire: ExperienceWire | null = null;
  @state() private hydration: DashboardHydration | null = null;
  @state() private error: string | null = null;
  /** The published row predates the Experience model and has no Blueprint to draw. */
  @state() private legacy = false;

  constructor() {
    super();
    localized(this);
  }

  private readonly frameCtx = emptyFrameContext();
  /** Document-level subscriptions: held only while this element is in the document. */
  private unsubscribers: (() => void)[] = [];

  connectedCallback(): void {
    super.connectedCallback();
    this.unsubscribers.push(
      // loom-ui's widgets format for the reader's locale.
      bridgeLoomUiLocale(),
      // Chrome re-renders from the catalogue in the browser, but the dashboard's own
      // words are translated server-side — so a locale change has to re-fetch the
      // page, not just repaint it.
      onLocaleChange(() => {
        void this.load();
      })
    );
    // Re-attached after a disconnect (which disposed the facade): load again.
    if (this.hasUpdated && this.token !== "") void this.load();
  }

  disconnectedCallback(): void {
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
    this.loadGen++; // a load still in flight is discarded when it lands
    this.hydration?.dispose();
    this.hydration = null;
    super.disconnectedCallback();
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

  /** Bumped by every load and by disconnect: a load that finds it moved was superseded. */
  private loadGen = 0;

  private async load(): Promise<void> {
    if (this.token === "") return;
    const gen = ++this.loadGen;
    const base = this.baseUrl;
    const token = this.token;
    this.error = null;
    this.legacy = false;
    this.wire = null;
    this.hydration?.dispose();
    this.hydration = null;
    try {
      const viewerToken = this.viewerToken;
      const res = await fetch(`${base}/api/public/pages/${token}`, {
        headers: { "accept-language": currentLocale() },
      });
      if (!res.ok) {
        // 410 `{ archived: true }`: the page exists, its dashboard version is archived - the same
        // notice as a version-less row, never "page not found".
        if (res.status === 410) {
          const body = (await res.json().catch(() => ({}))) as { archived?: unknown };
          if (body.archived === true) {
            if (gen !== this.loadGen) return;
            this.legacy = true;
            return;
          }
        }
        throw new Error(t("page not found"));
      }
      const page = (await res.json()) as PublicPageResponse;
      if (gen !== this.loadGen) return; // superseded or disconnected while fetching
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
        }).then((r) => {
          // A refused hydrate must reject (each widget then shows its error state), never feed an
          // error body to the loader as if it were a HydrationResponse.
          if (!r.ok) throw new Error(`hydrate failed (${r.status})`);
          return r.json() as Promise<HydrationResponse>;
        });
      const wire = wireOf(page);
      if (wire === null) {
        // Not "page not found": the page exists, it just has no Blueprint yet.
        this.legacy = true;
        return;
      }
      // No await since the generation check above, and createDashboardHydration is synchronous,
      // so this load is still current here.
      this.hydration = createDashboardHydration({ transport, dashboardId: page.dashboardId });
      this.wire = wire;
    } catch (e) {
      if (gen !== this.loadGen) return;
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
      --lu-text-dim: var(--gx-text-dim); /* also feeds --lu-text-caption */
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
    if (this.legacy) return html`<legacy-notice></legacy-notice>`;
    if (this.wire === null || this.hydration === null)
      return html`<div class="msg">${t("Loading…")}</div>`;
    return html`<dashboard-canvas
      .wire=${this.wire}
      .hydration=${this.hydration}
      .frame=${this.frameCtx}
    ></dashboard-canvas>`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "genui-page": GenuiPage;
  }
}
